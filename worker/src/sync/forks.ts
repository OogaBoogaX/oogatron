// Personal forks can wake an existing Ooga before a PR. Never resolve a new
// identity or insert an event here. A fork's push time only schedules a read.
import { OWNER } from "../config";
import { stateKey, syncStateUpsert } from "../db/queries";
import { Budget } from "./budget";
import { githubGraphQL, RateLimited } from "./github";
import type { PageInfo } from "./types";

const OBL = "oogaboogaland";
const WINDOW = 30 * 86400000; // the island's "away" boundary
const FORKS = `
query OblForks($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    id
    forks(first: 100, after: $after, privacy: PUBLIC,
          orderBy: { field: PUSHED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id databaseId pushedAt isArchived
        owner { ... on User { id databaseId } }
      }
    }
  }
  rateLimit { remaining }
}`;

interface Page<T> {
  nodes: (T | null)[];
  pageInfo: PageInfo;
}
interface Fork {
  id: string;
  databaseId: number;
  pushedAt: string | null;
  isArchived: boolean;
  owner: { id: string; databaseId?: number };
}
interface Scan {
  github_id: number;
  fork_id: string | null;
  pushed_at: string | null;
  fingerprints: string | null;
  checked_at: string | null;
}

// Repository.pushedAt can move on a deletion, a sync or a later unrelated
// push. Only repository activity ties a particular ref update to its time.
interface Activity {
  id: number;
  ref: string;
  activity_type: string;
  timestamp: string;
  before: string;
  after: string;
  actor: { id: number } | null;
}

interface Commit {
  oid: string;
  author: { user: { id: string } | null } | null;
  parents: { totalCount: number };
}

type Options = { signal: AbortSignal; requireComplete: true };
const ZERO = "0".repeat(40);
const UPDATES = new Set(["branch_creation", "push", "force_push"]);
const MAX_SEEN = 1000;

// Remember repeat commits even when their first push falls off GitHub's
// activity page. The private marker is specific to this owner and commit.
async function fingerprint(owner: string, oid: string) {
  const bytes = new TextEncoder().encode(owner + ":" + oid);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest, 0, 16)));
}

async function readPushes(
  env: Env,
  budget: Budget,
  options: Options,
  upstream: string,
  fork: Fork,
  scan: Scan,
  oldest: number,
  now: number,
) {
  budget.spend();
  const res = await fetch(
    `https://api.github.com/repositories/${fork.databaseId}/activity?per_page=100`,
    {
      headers: {
        authorization: `bearer ${env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "user-agent": "oogatron",
      },
      signal: options.signal,
    },
  );
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 403 || res.status === 429)
      throw new RateLimited("GitHub activity limit");
    throw new Error("GitHub activity unavailable");
  }
  const activities = await res.json<Activity[]>();
  const updates = activities
    .filter(
      (a) => a.ref?.startsWith("refs/heads/") && Date.parse(a.timestamp) <= now,
    )
    .sort(
      (a, b) =>
        Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.id - b.id,
    );
  const seen = new Map<string, number>(JSON.parse(scan.fingerprints ?? "[]"));
  for (const [key, time] of seen) if (time < oldest) seen.delete(key);
  // Overlap the last reading in case two ref updates shared a second.
  // On upgrade the old commit-time scanner has no fingerprints. Replay
  // recent updates once, even if the fork hasn't changed since then.
  const since =
    scan.fork_id === fork.id && scan.fingerprints && scan.pushed_at
      ? Math.max(oldest, Date.parse(scan.pushed_at) - 60000)
      : oldest;

  // Ask about the exact heads GitHub recorded, even if the branch has
  // since moved. Compare the owner's history on either side of an update
  // so another author's work atop their older commit cannot wake them.
  const ids = new Map<string, string>();
  for (const a of updates) {
    if (Date.parse(a.timestamp) < since) continue;
    for (const oid of [a.before, a.after]) {
      if (oid !== ZERO && !ids.has(oid)) ids.set(oid, "c" + ids.size);
    }
  }
  const candidates: { oid: string; at: string }[] = [];
  if (ids.size) {
    const fields = [...ids].map(([oid, alias]) => {
      if (!/^[0-9a-f]{40}$/.test(oid))
        throw new Error("Invalid activity commit");
      return `${alias}: object(oid: "${oid}") { ... on Commit { ...OwnerHistory } }`;
    });
    const query = `
      query OblForkPushes($fork: ID!, $owner: ID!) {
        node(id: $fork) { ... on Repository {
          visibility parent { id } owner { id }
          ${fields.join("\n")}
        } }
        rateLimit { remaining }
      }
      fragment OwnerHistory on Commit {
        history(first: 10, author: { id: $owner }) {
          nodes { oid author { user { id } } parents(first: 1) { totalCount } }
        }
      }`;
    const { data } = await githubGraphQL(
      env,
      budget,
      query,
      { fork: fork.id, owner: fork.owner.id },
      options,
    );
    const repo = data.node as
      | ({
          visibility: string;
          parent: { id: string } | null;
          owner: { id: string };
        } & Record<string, { history: { nodes: Commit[] } } | null>)
      | null;
    if (
      repo?.visibility !== "PUBLIC" ||
      repo.parent?.id !== upstream ||
      repo.owner.id !== fork.owner.id
    )
      throw new Error("Fork changed during scan");
    const history = (oid: string) => {
      if (oid === ZERO) return [];
      const head = repo[ids.get(oid)!];
      if (!head) throw new Error("Incomplete fork history");
      return head.history.nodes;
    };
    const known = new Set<string>();
    for (const a of updates) {
      const time = Date.parse(a.timestamp);
      if (time < since) {
        known.add(a.before);
        known.add(a.after);
        continue;
      }
      for (const c of history(a.before)) known.add(c.oid);
      if (known.has(a.after)) continue;
      for (const c of history(a.after)) {
        if (known.has(c.oid)) continue;
        known.add(c.oid);
        if (c.author?.user?.id !== fork.owner.id || c.parents.totalCount > 1)
          continue;
        const key = await fingerprint(fork.owner.id, c.oid);
        if (seen.has(key)) continue;
        seen.set(key, time);
        if (a.actor?.id === scan.github_id && UPDATES.has(a.activity_type)) {
          candidates.push({ oid: c.oid, at: new Date(time).toISOString() });
        }
      }
    }
  }
  return {
    candidates,
    fingerprints: JSON.stringify([...seen].slice(-MAX_SEEN)),
  };
}

export async function syncForks(
  env: Env,
  budget: Budget,
  state: Map<string, unknown>,
): Promise<boolean> {
  const db = env.DB;
  // Include pushes made during the ordinary walks. Freeze one cutoff for
  // both the fork list and its activity so later pushes stay pending.
  const timeNow = Date.now(),
    now = new Date(timeNow).toISOString(),
    oldest = timeNow - WINDOW;
  const cutoff = new Date(oldest).toISOString();
  const options: Options = {
    signal: AbortSignal.timeout(8000),
    requireComplete: true,
  };
  const after = state.get(stateKey(OBL, "forks")) ?? null;
  const { data } = await githubGraphQL(
    env,
    budget,
    FORKS,
    {
      owner: OWNER,
      name: OBL,
      after,
    },
    options,
  );
  const root = data.repository as { id: string; forks: Page<Fork> };
  const { nodes, pageInfo } = root.forks;
  const candidates = nodes.filter((fork): fork is Fork => {
    if (
      !fork?.databaseId ||
      !fork.pushedAt ||
      fork.isArchived ||
      !fork.owner.databaseId
    )
      return false;
    const pushed = Date.parse(fork.pushedAt);
    return pushed >= oldest && pushed <= timeNow;
  });
  budget.spend();
  const rows = await db
    .prepare(
      `SELECT c.github_id, f.fork_id, f.pushed_at, f.fingerprints, f.checked_at
     FROM contributors c LEFT JOIN obl_fork_activity f ON f.github_id = c.github_id
     WHERE c.github_id IN (SELECT value FROM json_each(?)) AND c.is_bot = 0`,
    )
    .bind(JSON.stringify(candidates.map((f) => f.owner.databaseId)))
    .all<Scan>();
  const known = new Map(rows.results.map((row) => [row.github_id, row]));
  const pending: { fork: Fork; scan: Scan }[] = [];
  for (const fork of candidates) {
    const scan = known.get(fork.owner.databaseId!);
    if (!scan) continue;
    if (
      scan.fork_id === fork.id &&
      scan.fingerprints !== null &&
      scan.pushed_at === fork.pushedAt
    ) {
      // Recheck a recent push once after a minute for lagging activity.
      // A shorter ordinary walk next time must not add a third read.
      const recheck = Date.parse(fork.pushedAt!) + 60000;
      if (timeNow < recheck || Date.parse(scan.checked_at!) >= recheck)
        continue;
    }
    pending.push({ fork, scan });
  }
  // Take turns even if someone pushes every minute. For the one-time
  // transition, start with GitHub's most recent pushes, just as on cold start.
  const priority = (scan: Scan) =>
    scan.fingerprints === null && scan.pushed_at ? "" : (scan.checked_at ?? "");
  pending.sort((a, b) => priority(a.scan).localeCompare(priority(b.scan)));
  const writes: D1PreparedStatement[] = [];
  const next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  if (next !== after) writes.push(syncStateUpsert(db, OBL, "forks", next));
  writes.push(
    db
      .prepare("DELETE FROM obl_fork_activity WHERE checked_at < ?")
      .bind(cutoff),
  );
  for (const { fork, scan } of pending) {
    // Leave room for activity, a GraphQL read with one retry and the D1 batch.
    if (!budget.canAfford(4) || budget.rateRemaining <= 500) break;
    let page;
    try {
      page = await readPushes(
        env,
        budget,
        options,
        root.id,
        fork,
        scan,
        oldest,
        timeNow,
      );
    } catch (error) {
      // A slow fork yields its turn but keeps its previous good reading.
      console.warn(JSON.stringify({ event: "fork_page_failed" }));
      if (error instanceof RateLimited) break;
      writes.push(
        db
          .prepare(
            `INSERT INTO obl_fork_activity (github_id, fork_id, pushed_at, checked_at)
         VALUES (?, ?, '', ?) ON CONFLICT(github_id) DO UPDATE SET
         checked_at=excluded.checked_at,pushed_at=''`,
          )
          .bind(scan.github_id, fork.id, now),
      );
      break;
    }
    writes.push(
      db
        .prepare(
          `INSERT INTO obl_fork_activity (github_id,fork_id,pushed_at,checked_at,fingerprints)
         VALUES (?,?,?,?,?)
         ON CONFLICT(github_id) DO UPDATE SET fork_id=excluded.fork_id,
           pushed_at=excluded.pushed_at,checked_at=excluded.checked_at,
           fingerprints=excluded.fingerprints,refs_after=NULL`,
        )
        .bind(scan.github_id, fork.id, fork.pushedAt, now, page.fingerprints),
    );
    if (page.candidates.length) {
      // Only newly introduced work absent from upstream can move the clock.
      writes.push(
        db
          .prepare(
            `WITH eligible AS (
          SELECT MAX(json_extract(value,'$.at')) AS stamp FROM json_each(?1) p
          WHERE NOT EXISTS (SELECT 1 FROM activity_events WHERE repo=?2
            AND external_id=json_extract(p.value,'$.oid'))
         )
         UPDATE obl_fork_activity SET last_push_at=(SELECT stamp FROM eligible), last_commit_at=NULL
         WHERE github_id=?3 AND COALESCE(last_push_at,last_commit_at,'') < (SELECT stamp FROM eligible)
         RETURNING last_push_at`,
          )
          .bind(JSON.stringify(page.candidates), OBL, scan.github_id),
      );
    }
  }
  budget.spend();
  const results = await db.batch(writes);
  return results.some((r) => r.results.length > 0);
}

// Join on stable account id so a rename follows the existing identity. No
// branch, repository name, commit text or SHA is retained or published.
export async function forkActivity(db: D1Database) {
  const result = await db
    .prepare(
      `SELECT c.login, COALESCE(f.last_push_at, f.last_commit_at) AS last_seen_at
     FROM obl_fork_activity f JOIN contributors c ON c.github_id = f.github_id
     WHERE c.is_bot = 0 AND COALESCE(f.last_push_at, f.last_commit_at) >= ? ORDER BY c.login`,
    )
    .bind(new Date(Date.now() - WINDOW).toISOString())
    .all();
  return result.results;
}
