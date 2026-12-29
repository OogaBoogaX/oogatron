// Personal forks can wake an existing Ooga before a PR. Never resolve a new
// identity or insert an event here. A fork's push time only schedules a read.
import { OWNER } from "../config";
import { stateKey, syncStateUpsert } from "../db/queries";
import { Budget } from "./budget";
import { githubGraphQL, RateLimited } from "./github";
import type { PageInfo } from "./types";
import { measureRows, type TrialReading } from "./fork-trial";

const OBL = "oogaboogaland";
const WINDOW = 30 * 86400000; // the island's "away" boundary

export function pruneProjectForks(db: D1Database, at: number) {
  return db
    .prepare("DELETE FROM project_forks WHERE checked_at < ?")
    .bind(new Date(at - WINDOW).toISOString());
}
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

type Options = {
  signal: AbortSignal;
  requireComplete: true;
  retry?: false;
  projectTrial?: TrialReading;
};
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
  if (options.projectTrial) options.projectTrial.github++;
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
          visibility isArchived parent { id } owner { id }
          ${fields.join("\n")}
        } }
        rateLimit { remaining }
      }
      fragment OwnerHistory on Commit {
        history(first: 10, author: { id: $owner }) {
          nodes { oid author { user { id } } parents(first: 1) { totalCount } }
        }
      }`;
    if (options.projectTrial) options.projectTrial.github++;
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
          isArchived: boolean;
          parent: { id: string } | null;
          owner: { id: string };
        } & Record<string, { history: { nodes: Commit[] } } | null>)
      | null;
    if (
      repo?.visibility !== "PUBLIC" ||
      repo.isArchived ||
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

// OBL and the other projects use identical eligibility and retry windows.
async function forkPage(
  env: Env,
  budget: Budget,
  state: Map<string, unknown>,
  name: string,
  timeNow: number,
  options: Options,
) {
  const db = env.DB;
  const oldest = timeNow - WINDOW;
  const after = state.get(stateKey(name, "forks")) ?? null;
  if (options.projectTrial) options.projectTrial.github++;
  const { data } = await githubGraphQL(
    env,
    budget,
    FORKS,
    {
      owner: OWNER,
      name,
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
  const writes: D1PreparedStatement[] = [];
  const next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  if (next !== after) writes.push(syncStateUpsert(db, name, "forks", next));
  const pending: { fork: Fork; scan: Scan }[] = [];
  if (!candidates.length && name !== OBL)
    return { pending, writes, upstream: root.id, active: pageInfo.hasNextPage };
  budget.spend();
  const source =
    name === OBL
      ? "obl_fork_activity f ON f.github_id = c.github_id"
      : "project_forks f ON f.github_id = c.github_id AND f.repo = ?2";
  const ids = JSON.stringify(candidates.map((f) => f.owner.databaseId));
  const rows = await db
    .prepare(
      `SELECT c.github_id, f.fork_id, f.pushed_at, f.fingerprints, f.checked_at
     FROM contributors c LEFT JOIN ${source}
     WHERE c.github_id IN (SELECT value FROM json_each(?1)) AND c.is_bot = 0`,
    )
    .bind(...(name === OBL ? [ids] : [ids, name]))
    .all<Scan>();
  measureRows(options.projectTrial, rows);
  const known = new Map(rows.results.map((row) => [row.github_id, row]));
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
  return { pending, writes, upstream: root.id, active: true };
}

export async function syncForks(
  env: Env,
  budget: Budget,
  state: Map<string, unknown>,
  projects: string[] = [],
  deadline = 0,
  trial?: TrialReading,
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
  if (trial) trial.obl = "listing";
  const { pending, writes, upstream } = await forkPage(
    env,
    budget,
    state,
    OBL,
    timeNow,
    options,
  );
  writes.push(
    db
      .prepare("DELETE FROM obl_fork_activity WHERE checked_at < ?")
      .bind(cutoff),
  );
  if (trial) {
    trial.oblPending = pending.length;
    trial.obl = pending.length ? "deferred" : "quiet";
  }
  for (const { fork, scan } of pending) {
    // Leave room for activity, a GraphQL read with one retry and the D1 batch.
    if (!budget.canAfford(4) || budget.rateRemaining <= 500) break;
    if (trial)
      trial.obl =
        scan.pushed_at === fork.pushedAt
          ? "follow-up"
          : scan.pushed_at === ""
            ? "retry"
            : "read";
    let page;
    try {
      page = await readPushes(
        env,
        budget,
        options,
        upstream,
        fork,
        scan,
        oldest,
        timeNow,
      );
    } catch (error) {
      if (trial) trial.failed = true;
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
  // Never put a secondary network request in front of an OBL update or
  // follow-up. Leave time at the end of the minute for normal housekeeping.
  const turn =
    !pending.length &&
    projects.length &&
    budget.canAfford(4) &&
    Number.isFinite(budget.rateRemaining) &&
    budget.rateRemaining > 1000 &&
    Date.now() + 8000 < deadline
      ? nextProject(state, projects, timeNow)
      : null;
  if (turn) {
    writes.push(
      pruneProjectForks(db, timeNow),
      db
        .prepare(
          `SELECT f.* FROM project_forks f JOIN contributors c USING (github_id)
        WHERE f.pending IS NOT NULL AND c.is_bot=0 AND f.repo IN (SELECT value FROM json_each(?))
        ORDER BY f.checked_at, f.repo, f.github_id LIMIT 1`,
        )
        .bind(JSON.stringify(projects)),
    );
  }
  budget.spend();
  const results = await db.batch(writes);
  if (trial) {
    trial.oblMs = Date.now() - timeNow;
    trial.quota = budget.rateRemaining;
  }
  if (!turn) {
    if (trial) {
      const row = results.at(-1)!.results[0] as
        { last_push_at: string } | undefined;
      if (row) trial.oblPushAgeMs = Date.now() - Date.parse(row.last_push_at);
    }
    return results.some((r) => r.results.length > 0);
  }
  const job = results.at(-1)!.results[0] as unknown as Job | undefined;
  const before = budget.spent,
    started = Date.now();
  if (trial) {
    measureRows(trial, results.at(-2)!);
    measureRows(trial, results.at(-1)!);
    trial.task = job ? "verify" : "list";
  }
  try {
    if (!options.signal.aborted && started < deadline)
      await projectTurn(
        env,
        budget,
        state,
        turn,
        job,
        options.signal,
        timeNow,
        trial,
      );
  } finally {
    if (trial) {
      trial.projectMs = Date.now() - started;
      trial.projectRequests = budget.spent - before;
      trial.quota = budget.rateRemaining;
    }
  }
  // Extra projects ride the next normal cache refresh. They must never
  // invalidate an OBL cache or cause an extra full stats rebuild.
  return false;
}

// Only project names and deadlines go into the private rotation. Missing
// projects start immediately, and an OBL preemption never spends a turn.
function nextProject(
  state: Map<string, unknown>,
  projects: string[],
  now: number,
) {
  const saved = state.get(stateKey("*", "fork_rotation")) as
    [string, number][] | undefined;
  const due = new Map(saved);
  let name = projects[0];
  for (const project of projects) {
    if ((due.get(project) ?? 0) < (due.get(name) ?? 0)) name = project;
  }
  if ((due.get(name) ?? 0) > now) return null;
  return {
    name,
    advance(db: D1Database, minutes: number) {
      due.set(name, now + minutes * 60000);
      return syncStateUpsert(
        db,
        "*",
        "fork_rotation",
        projects.map((p) => [p, due.get(p) ?? 0]),
      );
    },
  };
}

interface Job extends Scan {
  last_push_at: string | null;
  repo: string;
  pending: string;
}

// An idle OBL pass leaves three requests. Use one such pass to discover
// changes (list, match, queue) and one per owner to verify them (activity,
// history, write). A failed job yields until its project's next listing.
// No branch names, raw commits or fork names go into the queue.
async function projectTurn(
  env: Env,
  budget: Budget,
  state: Map<string, unknown>,
  turn: NonNullable<ReturnType<typeof nextProject>>,
  job: Job | undefined,
  signal: AbortSignal,
  timeNow: number,
  trial?: TrialReading,
) {
  const db = env.DB;
  const options: Options = {
    signal,
    requireComplete: true,
    retry: false,
    projectTrial: trial,
  };
  const now = new Date(timeNow).toISOString();
  if (job) {
    const { upstream, fork } = JSON.parse(job.pending) as {
      upstream: string;
      fork: Fork;
    };
    let page;
    try {
      page = await readPushes(
        env,
        budget,
        options,
        upstream,
        fork,
        job,
        timeNow - WINDOW,
        timeNow,
      );
    } catch (error) {
      budget.spend();
      const cleared = await db
        .prepare(
          "UPDATE project_forks SET pending=NULL WHERE repo=? AND github_id=?",
        )
        .bind(job.repo, job.github_id)
        .run();
      measureRows(trial, cleared);
      throw error;
    }
    budget.spend();
    const verified = await db
      .prepare(
        `WITH eligible AS (
        SELECT MAX(json_extract(value,'$.at')) AS stamp FROM json_each(?1) p
        WHERE NOT EXISTS (SELECT 1 FROM activity_events WHERE repo=?2
          AND external_id=json_extract(p.value,'$.oid'))
      )
      UPDATE project_forks SET pending=NULL, fork_id=?4, pushed_at=?5, checked_at=?6, fingerprints=?7,
        last_push_at=CASE WHEN (SELECT stamp FROM eligible)>COALESCE(last_push_at,'')
          THEN (SELECT stamp FROM eligible) ELSE last_push_at END
      WHERE repo=?2 AND github_id=?3 RETURNING last_push_at`,
      )
      .bind(
        JSON.stringify(page.candidates),
        job.repo,
        job.github_id,
        fork.id,
        fork.pushedAt,
        now,
        page.fingerprints,
      )
      .all<{ last_push_at: string | null }>();
    measureRows(trial, verified);
    const stamp = verified.results[0]?.last_push_at;
    if (trial && stamp && stamp !== job.last_push_at)
      trial.withinHour = Date.now() - Date.parse(stamp) < 3600000;
    return;
  }

  const { name, advance } = turn;
  let page;
  try {
    page = await forkPage(env, budget, state, name, timeNow, options);
  } catch (error) {
    budget.spend();
    measureRows(trial, await advance(db, 1).run());
    throw error;
  }
  const { upstream, pending, writes } = page;
  // A queued page keeps the next turn available for its first check.
  // Leave unchanged projects alone for five minutes, empty ones for 15.
  writes.push(advance(db, pending.length ? 0 : page.active ? 5 : 15));
  if (pending.length) {
    // At most one page awaiting verification. Bind it as one parameter so
    // even 100 simultaneous updates fit in the same D1 statement.
    writes.push(
      db
        .prepare(
          `INSERT INTO project_forks(repo, github_id, checked_at, pending)
      SELECT ?1, json_extract(value,'$.fork.owner.databaseId'), ?2, value FROM json_each(?3) WHERE true
      ON CONFLICT(repo,github_id) DO UPDATE SET pending=excluded.pending`,
        )
        .bind(
          name,
          now,
          JSON.stringify(pending.map(({ fork }) => ({ upstream, fork }))),
        ),
    );
  }
  budget.spend();
  const queued = await db.batch(writes);
  if (trial) for (const result of queued) measureRows(trial, result);
}

// Join on stable account id so a rename follows the existing identity.
// Project names identify upstreams only. Never publish a fork or branch.
export async function forkActivity(db: D1Database, projects = false) {
  const result = await db
    .prepare(
      `SELECT c.login, COALESCE(f.last_push_at, f.last_commit_at) AS last_seen_at${projects ? ", NULL AS repo" : ""}
     FROM obl_fork_activity f JOIN contributors c ON c.github_id = f.github_id
     WHERE c.is_bot = 0 AND COALESCE(f.last_push_at, f.last_commit_at) >= ?1
     ${
       projects
         ? `UNION ALL SELECT c.login, f.last_push_at, f.repo FROM project_forks f
       JOIN contributors c USING (github_id) JOIN repos r ON r.name=f.repo
       WHERE c.is_bot=0 AND r.is_active=1 AND f.last_push_at>=?1`
         : ""
     }
     ORDER BY 1`,
    )
    .bind(new Date(Date.now() - WINDOW).toISOString())
    .all<{ login: string; last_seen_at: string; repo?: string | null }>();
  return result.results;
}
