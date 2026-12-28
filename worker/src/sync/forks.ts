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
        id pushedAt isArchived
        owner { ... on User { id databaseId } }
      }
    }
  }
  rateLimit { remaining }
}`;

// Query by id so renames are harmless. An upstream sync or another author
// may sit above the owner's work. Ask for their history on every branch,
// including the default branch, and skip merge commits made by syncing.
const BRANCHES = `
query OblForkBranches($fork: ID!, $owner: ID!, $after: String, $since: GitTimestamp!) {
  node(id: $fork) {
    ... on Repository {
      visibility parent { id } owner { id }
      refs(refPrefix: "refs/heads/", first: 25, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          target { ... on Commit {
            history(first: 10, author: { id: $owner }, since: $since) {
              nodes { oid committedDate author { user { id } } parents(first: 1) { totalCount } }
            }
          } }
        }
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
  pushedAt: string | null;
  isArchived: boolean;
  owner: { id: string; databaseId?: number };
}
interface Branch {
  target: {
    history: {
      nodes: Array<{
        oid: string;
        committedDate: string;
        author: { user: { id: string } | null } | null;
        parents: { totalCount: number };
      } | null>;
    };
  };
}
interface Scan {
  github_id: number;
  fork_id: string | null;
  pushed_at: string | null;
  refs_after: string | null;
  checked_at: string | null;
  last_commit_at: string | null;
}

export async function syncForks(
  env: Env,
  budget: Budget,
  state: Map<string, unknown>,
  now: string,
): Promise<boolean> {
  const db = env.DB;
  const timeNow = Date.parse(now),
    oldest = timeNow - WINDOW;
  const cutoff = new Date(oldest).toISOString();
  const options = { signal: AbortSignal.timeout(8000), requireComplete: true };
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
  // The ordinary walks may have taken several seconds. If a push arrived
  // after this run started, leave it pending instead of marking an unseen
  // commit as already read while rejecting future timestamps.
  const candidates = nodes.filter((fork): fork is Fork => {
    if (!fork?.pushedAt || fork.isArchived || !fork.owner.databaseId)
      return false;
    const pushed = Date.parse(fork.pushedAt);
    return pushed >= oldest && pushed <= timeNow;
  });
  budget.spend();
  const rows = await db
    .prepare(
      `SELECT c.github_id, f.fork_id, f.pushed_at, f.refs_after, f.checked_at, f.last_commit_at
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
      !scan.refs_after &&
      scan.pushed_at === fork.pushedAt
    )
      continue;
    pending.push({ fork, scan });
  }
  // Take turns even if someone pushes every minute or has hundreds of refs.
  // For a cold start, GitHub already put the most recent pushes first.
  pending.sort((a, b) =>
    (a.scan.checked_at ?? "").localeCompare(b.scan.checked_at ?? ""),
  );
  const writes: D1PreparedStatement[] = [];
  const next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  if (next !== after) writes.push(syncStateUpsert(db, OBL, "forks", next));
  writes.push(
    db
      .prepare("DELETE FROM obl_fork_activity WHERE checked_at < ?")
      .bind(cutoff),
  );
  for (const { fork, scan } of pending) {
    // Leave room for a GitHub retry and the single D1 batch.
    if (!budget.canAfford(3) || budget.rateRemaining <= 500) break;
    const cursor = scan.fork_id === fork.id ? scan.refs_after : null;
    const since =
      scan.last_commit_at && scan.last_commit_at > cutoff
        ? scan.last_commit_at
        : cutoff;
    let page;
    try {
      page = await githubGraphQL(
        env,
        budget,
        BRANCHES,
        {
          fork: fork.id,
          owner: fork.owner.id,
          after: cursor,
          since,
        },
        options,
      );
    } catch (error) {
      // Keep any completed pages. A slow fork yields its turn but stays
      // pending with the last good cursor and timestamp.
      console.warn(JSON.stringify({ event: "fork_page_failed" }));
      if (error instanceof RateLimited) break;
      writes.push(
        db
          .prepare(
            `INSERT INTO obl_fork_activity (github_id, fork_id, pushed_at, checked_at)
         VALUES (?, ?, '', ?) ON CONFLICT(github_id) DO UPDATE SET checked_at=excluded.checked_at`,
          )
          .bind(scan.github_id, fork.id, now),
      );
      if (options.signal.aborted) break;
      continue;
    }
    const repo = page.data.node as {
      visibility: string;
      parent: { id: string } | null;
      owner: { id: string };
      refs: Page<Branch>;
    } | null;
    if (
      repo?.visibility !== "PUBLIC" ||
      repo.parent?.id !== root.id ||
      repo.owner.id !== fork.owner.id
    )
      continue;
    let newest = Date.parse(since);
    let oid: string | null = null;
    for (const ref of repo.refs.nodes) {
      for (const commit of ref?.target?.history?.nodes ?? []) {
        if (
          commit?.author?.user?.id !== fork.owner.id ||
          commit.parents.totalCount > 1
        )
          continue;
        const time = Date.parse(commit.committedDate);
        if (time > newest && time <= timeNow) {
          newest = time;
          oid = commit.oid;
        }
      }
    }
    // Pin the original watermark through pagination. A concurrent push
    // schedules another pass, even on a branch we have already read.
    const info = repo.refs.pageInfo;
    writes.push(
      db
        .prepare(
          `INSERT INTO obl_fork_activity (github_id, fork_id, pushed_at, refs_after, checked_at, last_commit_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(github_id) DO UPDATE SET fork_id=excluded.fork_id, pushed_at=excluded.pushed_at,
         refs_after=excluded.refs_after, checked_at=excluded.checked_at`,
        )
        .bind(
          scan.github_id,
          fork.id,
          cursor ? scan.pushed_at : fork.pushedAt,
          info.hasNextPage ? info.endCursor : null,
          now,
        ),
    );
    if (oid) {
      // A branch copied from rock or an already tracked PR adds nothing.
      writes.push(
        db
          .prepare(
            `UPDATE obl_fork_activity SET last_commit_at = ?1
         WHERE github_id = ?2 AND COALESCE(last_commit_at, '') < ?1
         AND NOT EXISTS (SELECT 1 FROM activity_events WHERE repo = ?3 AND external_id = ?4)
         RETURNING last_commit_at`,
          )
          .bind(new Date(newest).toISOString(), scan.github_id, OBL, oid),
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
      `SELECT c.login, f.last_commit_at AS last_seen_at
     FROM obl_fork_activity f JOIN contributors c ON c.github_id = f.github_id
     WHERE c.is_bot = 0 AND f.last_commit_at >= ? ORDER BY c.login`,
    )
    .bind(new Date(Date.now() - WINDOW).toISOString())
    .all();
  return result.results;
}
