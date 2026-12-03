import { env, fetchMock } from "cloudflare:test";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { runSync } from "../src/sync/run";
import { handleHealth } from "../src/api/health";
import { parseCommitsPage } from "../src/sync/commits";
import { isCountableReview, parsePrNode } from "../src/sync/prs";
import { ContributorResolver } from "../src/sync/identity";
import { actorFrom } from "../src/sync/types";
import commitsPage from "./fixtures/graphql/commits-page.json";
import prsPage from "./fixtures/graphql/prs-page.json";
import issuesPage from "./fixtures/graphql/issues-page.json";
import commitComments from "./fixtures/graphql/commit-comments.json";
import orgRepos from "./fixtures/graphql/org-repos.json";

// One dispatcher for the whole file; tests swap the OrgRepos response via
// this variable (undici keeps persisted interceptors registered across
// tests, so per-test intercepts on the same path would shadow each other).
let orgReposResponse: unknown = orgRepos;
// Set by a test to have GitHub refuse the PR query as rate limited, after the
// run has already committed its commit pages.
let rateLimitPrs = false;

// GitHub's current login by account id, for the per-run refresh of one
// account; any other account is gone (404).
const currentLogins = new Map<number, string>();

function mockGitHub() {
  fetchMock
    .get("https://api.github.com")
    .intercept({ path: /^\/user\/\d+$/, method: "GET" })
    .reply((opts) => {
      const id = Number(String(opts.path).split("/")[2]);
      const login = currentLogins.get(id);
      return {
        statusCode: login ? 200 : 404,
        data: JSON.stringify(login ? { id, login, type: "User" } : {}),
      };
    })
    .persist();
  fetchMock
    .get("https://api.github.com")
    .intercept({ path: "/graphql", method: "POST" })
    .reply(200, (opts) => {
      const body = JSON.parse(String(opts.body)) as { query: string };
      if (body.query.includes("query OrgRepos")) return orgReposResponse as any;
      if (body.query.includes("query Commits")) return commitsPage;
      if (body.query.includes("query PRs"))
        return rateLimitPrs
          ? ({
              errors: [{ type: "RATE_LIMITED", message: "rate limited" }],
            } as any)
          : prsPage;
      if (body.query.includes("query Issues")) return issuesPage;
      if (body.query.includes("query CommitComments")) return commitComments;
      throw new Error(`unmocked GraphQL query: ${body.query.slice(0, 80)}`);
    })
    .persist();
}

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  mockGitHub();
});
afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  vi.restoreAllMocks();
});

async function eventCounts(repo?: string): Promise<Record<string, number>> {
  const rows = repo
    ? await env.DB.prepare(
        "SELECT type, COUNT(*) AS n FROM activity_events WHERE repo = ? GROUP BY type",
      )
        .bind(repo)
        .all<{ type: string; n: number }>()
    : await env.DB.prepare(
        "SELECT type, COUNT(*) AS n FROM activity_events GROUP BY type",
      ).all<{ type: string; n: number }>();
  return Object.fromEntries(rows.results.map((r) => [r.type, r.n]));
}

async function syncStateMap(): Promise<Map<string, unknown>> {
  const rows = await env.DB.prepare(
    "SELECT repo, source, cursor FROM sync_state",
  ).all<{ repo: string; source: string; cursor: string }>();
  return new Map(
    rows.results.map((r) => [`${r.repo}/${r.source}`, JSON.parse(r.cursor)]),
  );
}

describe("full sync against recorded GraphQL pages", () => {
  it("discovers renamed Foundry once and keeps BananaPayServer independent", async () => {
    orgReposResponse = {
      data: {
        organization: {
          repositories: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                name: "LightningFactory",
                isArchived: true,
                defaultBranchRef: { name: "old" },
              },
              {
                name: "lightningfoundry",
                isArchived: false,
                defaultBranchRef: { name: "rock" },
              },
              {
                name: "LIGHTNING-FOUNDRY",
                isArchived: true,
                defaultBranchRef: { name: "also-old" },
              },
              {
                name: "bananapayserver",
                isArchived: false,
                defaultBranchRef: { name: "main" },
              },
            ],
          },
        },
        rateLimit: { remaining: 4999, resetAt: "2026-01-07T13:00:00Z" },
      },
    };
    const result = await runSync(env, "admin");
    expect(result.done).toBe(true);
    const rows = await env.DB.prepare(
      "SELECT name, default_branch, is_active FROM repos ORDER BY name",
    ).all();
    expect(rows.results).toEqual([
      { name: "bananapayserver", default_branch: "main", is_active: 1 },
      { name: "lightningfoundry", default_branch: "rock", is_active: 1 },
    ]);
    // The same recorded GitHub IDs count once in each independent repo;
    // historical names neither add a third copy nor suppress BananaPay.
    expect(await eventCounts("lightningfoundry")).toEqual(
      await eventCounts("bananapayserver"),
    );
    expect((await eventCounts("lightningfoundry")).commit).toBe(4);
    expect(
      (
        await env.DB.prepare(
          "SELECT DISTINCT repo FROM activity_events ORDER BY repo",
        ).all()
      ).results,
    ).toEqual([{ repo: "bananapayserver" }, { repo: "lightningfoundry" }]);
    const second = await runSync(env, "admin");
    expect(second.eventsWritten).toBe(0);
  });

  it("discovers repos, ingests every source, resolves identities, and is idempotent", async () => {
    orgReposResponse = orgRepos;

    const first = await runSync(env, "admin");
    expect(first.skipped).toBe(false);
    expect(first.kind).toBe("backfill");
    expect(first.done).toBe(true);

    // Discovery: archived and empty repos are stored but inactive.
    const repoRows = await env.DB.prepare(
      "SELECT name, default_branch, is_active FROM repos ORDER BY name",
    ).all<{ name: string; default_branch: string; is_active: number }>();
    expect(repoRows.results).toEqual([
      { name: "empty-cave", default_branch: "", is_active: 0 },
      { name: "entropylab", default_branch: "rock", is_active: 1 },
      { name: "mothballed", default_branch: "main", is_active: 0 },
    ]);

    const counts = await eventCounts();
    expect(counts).toEqual({
      // a1-a3 from the default branch; PR #1's branch commit is a1 again (one
      // row by SHA); PR #2's unmerged branch commit b1 counts on its own.
      commit: 4,
      pr: 2,
      review: 1, // APPROVED only: PENDING and the empty-body container are skipped
      merge: 1, // PR #1, credited to erik who pressed the button
      issue: 1, // issue #10, credited to its opener
      comment_review: 1,
      comment_issue: 4, // PR conversation x2 + issue comments x2
      comment_commit: 1,
    });
    const storedCommits = await env.DB.prepare(
      "SELECT payload FROM activity_events WHERE type = 'commit'",
    ).all<{ payload: string }>();
    // Neither walker fetches line counts. Every SHA keeps the same compact
    // payload, with the author date/headline still available for patch dedupe.
    for (const row of storedCommits.results) {
      expect(Object.keys(JSON.parse(row.payload)).sort()).toEqual([
        "authoredAt",
        "headline",
      ]);
    }
    const mergeRow = await env.DB.prepare(
      "SELECT external_id, payload FROM activity_events WHERE type = 'merge'",
    ).first<{ external_id: string; payload: string }>();
    expect(mergeRow!.external_id).toBe("merge:PR_kwDOtest0001");
    expect(JSON.parse(mergeRow!.payload).mergeCommit).toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3",
    );
    const prRows = await env.DB.prepare(
      "SELECT external_id, payload FROM activity_events WHERE type = 'pr' ORDER BY external_id",
    ).all<{ external_id: string; payload: string }>();
    expect(
      prRows.results.map((r) => [r.external_id, JSON.parse(r.payload).draft]),
    ).toEqual([
      ["PR_kwDOtest0001", false],
      ["PR_kwDOtest0002", true],
    ]);
    expect(JSON.parse(prRows.results[0].payload)).toMatchObject({
      additions: 120,
      deletions: 8,
    });
    const repoScan = await env.DB.prepare(
      "SELECT DISTINCT repo FROM activity_events",
    ).all<{ repo: string }>();
    expect(repoScan.results).toEqual([{ repo: "entropylab" }]);

    // Identity resolution.
    const contributors = await env.DB.prepare(
      "SELECT login, github_id, display_name, is_bot FROM contributors ORDER BY login",
    ).all<{
      login: string;
      github_id: number | null;
      display_name: string | null;
      is_bot: number;
    }>();
    const byLogin = new Map(contributors.results.map((c) => [c.login, c]));

    expect(byLogin.get("alice")).toMatchObject({ github_id: 1001, is_bot: 0 });
    // noreply email "2002+bob@..." recovered to a real identity:
    expect(byLogin.get("bob")).toMatchObject({ github_id: 2002 });
    // unknown email became a hash row; no raw email stored anywhere:
    const emailRow = contributors.results.find((c) =>
      c.login.startsWith("email:"),
    );
    expect(emailRow).toBeDefined();
    expect(emailRow!.login).toMatch(/^email:[0-9a-f]{16}$/);
    expect(emailRow!.display_name).toBe("Carol");
    const rawEmailScan = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM contributors WHERE login LIKE '%@%'",
    ).first<{ n: number }>();
    expect(rawEmailScan!.n).toBe(0);
    // Deleted PR author became ghost:
    expect(byLogin.get("ghost")).toBeDefined();

    // Rollups were recomputed and repo-scoped. Every one of the 15 raw events
    // is activity; the merge commit (...a3) is its author's commit and the
    // merge its own kind. b1, on open PR #2's branch alone, is activity but
    // not yet a contribution.
    const rollups = await env.DB.prepare(
      "SELECT SUM(count) AS n FROM daily_rollups WHERE repo = 'entropylab'",
    ).first<{ n: number }>();
    expect(rollups!.n).toBe(15);
    const commits = await env.DB.prepare(
      `SELECT SUM(count) AS count, SUM(tally) AS tally FROM daily_rollups WHERE type = 'commit'`,
    ).first();
    expect(commits).toEqual({ count: 4, tally: 3 }); // a1 + a2 + a3 landed

    // Sync state promoted to incremental, keyed per repo; the rotation
    // pointer recorded which repo led.
    const state = await syncStateMap();
    expect((state.get("entropylab/commits") as any).phase).toBe("incremental");
    expect((state.get("entropylab/commits") as any).since).toBe(
      "2026-01-07T12:00:00Z",
    );
    expect((state.get("entropylab/prs") as any).phase).toBe("incremental");
    expect((state.get("entropylab/issue_comments") as any).phase).toBe(
      "incremental",
    );
    expect((state.get("entropylab/commit_comments") as any).cursor).toBe(
      "cc-cursor-1",
    );
    expect(state.get("*/rotation")).toBe("entropylab");

    // Second run: incremental, and re-upserting the same pages changes nothing
    // — and reports nothing, so no rollup reconcile is triggered. The day's
    // full check already ran on the first run, so nothing rebuilds them.
    expect(first.eventsWritten).toBe(15);
    await env.DB.prepare("DELETE FROM daily_rollups WHERE type = 'pr'").run();
    const second = await runSync(env, "admin");
    expect(second.kind).toBe("incremental");
    expect(second.done).toBe(true);
    expect(second.eventsWritten).toBe(0);
    expect(await eventCounts()).toEqual(counts);
    const prRollups = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM daily_rollups WHERE type = 'pr'",
    ).first<{ n: number }>();
    expect(prRollups!.n).toBe(0); // untouched: nothing rebuilt them

    // An old stored commit with line counts is normalized once, without
    // changing its credit or flipping between the history and PR walkers.
    await env.DB.prepare(
      `UPDATE activity_events SET payload = json_set(payload, '$.additions', 120, '$.deletions', 8)
       WHERE type = 'commit' AND external_id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1'`,
    ).run();
    const third = await runSync(env, "admin");
    expect(third.eventsWritten).toBe(1);
    expect(await eventCounts()).toEqual(counts);
    expect((await runSync(env, "admin")).eventsWritten).toBe(0);
    // An event write moves only its own buckets: the deleted ones stay gone
    // until the next day's full check, which finds and repairs them.
    const prBuckets = () =>
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM daily_rollups WHERE type = 'pr'",
      ).first<{ n: number }>();
    expect((await prBuckets())!.n).toBe(0);
    await env.DB.prepare(
      "DELETE FROM sync_state WHERE repo = '*' AND source = 'rollups_checked'",
    ).run();
    const drift = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runSync(env, "admin");
    expect((await prBuckets())!.n).toBeGreaterThan(0);
    expect(drift.mock.calls.map((c) => JSON.parse(c[0]).event)).toContain(
      "rollups_drift",
    );
    drift.mockRestore();

    const contributorCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM contributors",
    ).first<{ n: number }>();
    expect(contributorCount!.n).toBe(contributors.results.length);
  });

  it("loops every active repo and rotates the lead between runs", async () => {
    orgReposResponse = {
      data: {
        organization: {
          repositories: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                name: "alpha",
                isArchived: false,
                defaultBranchRef: { name: "rock" },
              },
              {
                name: "beta",
                isArchived: false,
                defaultBranchRef: { name: "main" },
              },
            ],
          },
        },
        rateLimit: { remaining: 4999, resetAt: "2026-01-07T13:00:00Z" },
      },
    };

    const first = await runSync(env, "admin");
    expect(first.done).toBe(true);

    // Both repos ingested the recorded pages; uniqueness is repo-scoped, so
    // the same external ids land once per repo.
    const perRepo = {
      commit: 4,
      pr: 2,
      review: 1,
      merge: 1,
      issue: 1,
      comment_issue: 4,
      comment_review: 1,
      comment_commit: 1,
    };
    expect(await eventCounts("alpha")).toEqual(perRepo);
    expect(await eventCounts("beta")).toEqual(perRepo);

    // Round-robin: alphabetical order on the first run (no pointer), so
    // alpha led; the next run starts after it, so beta leads.
    expect((await syncStateMap()).get("*/rotation")).toBe("alpha");
    const second = await runSync(env, "admin");
    expect(second.done).toBe(true);
    expect((await syncStateMap()).get("*/rotation")).toBe("beta");
  });
});

describe("parseCommitsPage", () => {
  it("extracts events and the max committedDate", () => {
    const { events, pageInfo, maxSeen } = parseCommitsPage(
      commitsPage.data as Record<string, unknown>,
    );
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      type: "commit",
      externalId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1",
      actor: { githubId: 1001, login: "alice" },
      payload: {
        headline: "feat: add entropy sampler",
        authoredAt: "2026-01-05T10:00:00Z",
      },
    });
    expect(events[1].actor).toMatchObject({
      login: null,
      email: "2002+bob@users.noreply.github.com",
    });
    expect(pageInfo.hasNextPage).toBe(false);
    expect(maxSeen).toBe("2026-01-07T12:00:00Z");
  });
});

describe("parsePrNode branch commits", () => {
  const prs = prsPage.data.repository.pullRequests.nodes.filter(
    (n) => n !== null,
  ) as any[];

  it("maps branch commits exactly as the default-branch walk does", () => {
    const fromBranch = parsePrNode(prs[0], "rock").events.filter(
      (e) => e.type === "commit",
    );
    const fromHistory = parseCommitsPage(
      commitsPage.data as Record<string, unknown>,
    ).events.find((e) => e.externalId === fromBranch[0].externalId);
    expect(fromBranch).toHaveLength(1);
    // Byte-identical payloads, or the guarded upsert would flip the row
    // between walkers every run.
    expect(JSON.stringify(fromBranch[0])).toBe(JSON.stringify(fromHistory));
    expect(fromBranch[0].payload.authoredAt).toBe("2026-01-05T10:00:00Z");
  });

  it("queues a follow-up when a PR has more commits than one page", () => {
    const pr = {
      ...prs[1],
      commits: {
        ...prs[1].commits,
        pageInfo: { hasNextPage: true, endCursor: "commit-cursor-1" },
      },
    };
    expect(parsePrNode(pr, "rock").followUps).toEqual([
      {
        kind: "pr_overflow",
        nodeId: "PR_kwDOtest0002",
        prNumber: 2,
        reviewCursor: null,
        commentCursor: null,
        commitCursor: "commit-cursor-1",
        landed: false,
      },
    ]);
  });

  it("lands a PR's branch commits only when merged into the default branch with a merge commit", () => {
    const landed = (pr: any) =>
      parsePrNode(pr, "rock")
        .events.filter((e) => e.type === "commit")
        .map((e) => e.landed);
    expect(landed(prs[0])).toEqual([true]);
    const squashed = {
      ...prs[0],
      mergeCommit: { ...prs[0].mergeCommit, parents: { totalCount: 1 } },
    };
    expect(landed(squashed)).toEqual([false]);
    // A stacked PR merged into another PR's branch: its commits are not on
    // the default branch, whatever the merge.
    expect(landed({ ...prs[0], baseRefName: "feat/base" })).toEqual([false]);
    expect(landed(prs[1])).toEqual([false]); // still open
  });
});

describe("default-branch re-walk after migration 0013", () => {
  it("settles commits it never reached as unlanded, and lands the rest", async () => {
    orgReposResponse = orgRepos;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO contributors (id, login, github_id, is_bot) VALUES (1, 'alice', 1001, 0)",
      ),
      // An old invocation still running when the migration applied wrote its
      // incremental cursor back; the migration's marker still stands.
      env.DB.prepare(
        `INSERT INTO sync_state (repo, source, cursor, updated_at) VALUES
         ('entropylab', 'commits', '{"phase":"incremental","since":"2026-01-07T12:00:00Z"}', '2026-01-08')
         ON CONFLICT(repo, source) DO UPDATE SET cursor = excluded.cursor`,
      ),
      env.DB.prepare(
        `INSERT INTO activity_events (repo, contributor_id, type, external_id, occurred_at, payload, landed) VALUES
         ('entropylab', 1, 'commit', 'cccccccccccccccccccccccccccccccccccccc01', '2025-12-01T00:00:00Z', '{}', NULL),
         ('entropylab', 1, 'commit', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', '2026-01-06T09:00:00Z', '{}', NULL)`,
      ),
    ]);
    // Until the walk finishes, a commit from before the migration counts.
    expect(
      await env.DB.prepare(
        "SELECT SUM(tally) AS n FROM daily_rollups WHERE type = 'commit'",
      ).first("n"),
    ).toBe(2);
    await runSync(env, "admin");
    const landed = await env.DB.prepare(
      "SELECT external_id, landed FROM activity_events WHERE external_id IN ('cccccccccccccccccccccccccccccccccccccc01', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2') ORDER BY external_id",
    ).all();
    expect(landed.results).toEqual([
      { external_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2", landed: 1 },
      { external_id: "cccccccccccccccccccccccccccccccccccccc01", landed: 0 },
    ]);
    // Still activity, no longer a contribution.
    const stale = await env.DB.prepare(
      "SELECT count, tally FROM daily_rollups WHERE day = '2025-12-01' AND type = 'commit'",
    ).first();
    expect(stale).toEqual({ count: 1, tally: 0 });
    // The marker is spent; the next run walks incrementally.
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sync_state WHERE source = 'landed_rewalk'",
      ).first("n"),
    ).toBe(0);
  });
});

describe("isCountableReview", () => {
  it("skips containers and drafts, counts real submissions", () => {
    expect(isCountableReview("APPROVED", "")).toBe(true);
    expect(isCountableReview("CHANGES_REQUESTED", "")).toBe(true);
    expect(isCountableReview("DISMISSED", "")).toBe(true);
    expect(isCountableReview("COMMENTED", "")).toBe(false);
    expect(isCountableReview("COMMENTED", "  \n")).toBe(false);
    expect(isCountableReview("COMMENTED", "real prose")).toBe(true);
  });
});

describe("ContributorResolver", () => {
  it("writes nothing when re-resolving an unchanged contributor", async () => {
    const actor = {
      githubId: 4242,
      login: "alice",
      displayName: "Alice",
      avatarUrl: "https://avatars.example/alice",
      typename: "User",
      email: null,
    };
    const changes = async (): Promise<number[]> => {
      const resolver = await ContributorResolver.load(env.DB);
      const statements: D1PreparedStatement[] = [];
      await resolver.resolve(env.DB, actor, "2026-01-10T10:00:00Z", statements);
      if (!statements.length) return [];
      const results = await env.DB.batch(statements);
      return results.map((r) => r.meta.changes ?? 0);
    };
    expect(await changes()).toEqual([1]); // rule 2/3: insert
    expect(await changes()).toEqual([]); // rule 1: unchanged, nothing sent
    // A genuinely newer event still moves last_seen_at.
    const resolver = await ContributorResolver.load(env.DB);
    const statements: D1PreparedStatement[] = [];
    await resolver.resolve(env.DB, actor, "2026-02-01T00:00:00Z", statements);
    const [res] = await env.DB.batch(statements);
    expect(res.meta.changes).toBe(1);
    const row = await env.DB.prepare(
      "SELECT first_seen_at, last_seen_at FROM contributors WHERE login = 'alice'",
    ).first();
    expect(row).toEqual({
      first_seen_at: "2026-01-10T10:00:00Z",
      last_seen_at: "2026-02-01T00:00:00Z",
    });
  });

  // Regression: git author names differ between a person's machines, and the
  // commit overlap re-reads older commits every run, which renamed the row
  // back and forth on each one (~470k writes a day).
  it("takes the display name from the newest commit, and older re-reads change nothing", async () => {
    const actor = (displayName: string) => ({
      githubId: 5151,
      login: "wsb",
      displayName,
      avatarUrl: "https://avatars.example/wsb",
      typename: "User",
      email: null,
    });
    const changes = async (name: string, at: string): Promise<number[]> => {
      const resolver = await ContributorResolver.load(env.DB);
      const statements: D1PreparedStatement[] = [];
      await resolver.resolve(env.DB, actor(name), at, statements);
      if (!statements.length) return [];
      const results = await env.DB.batch(statements);
      return results.map((r) => r.meta.changes ?? 0);
    };
    const name = async () =>
      (await env.DB.prepare(
        "SELECT display_name FROM contributors WHERE login = 'wsb'",
      ).first<{ display_name: string }>())!.display_name;
    expect(await changes("Laptop Name", "2026-03-01T00:00:00Z")).toEqual([1]);
    expect(await changes("Desktop Name", "2026-03-02T00:00:00Z")).toEqual([1]);
    expect(await name()).toBe("Desktop Name");
    for (let i = 0; i < 3; i++) {
      expect(await changes("Laptop Name", "2026-03-01T00:00:00Z")).toEqual([]);
      expect(await changes("Desktop Name", "2026-03-02T00:00:00Z")).toEqual([]);
    }
    expect(await name()).toBe("Desktop Name");
    expect(await changes("Laptop Name", "2026-03-03T00:00:00Z")).toEqual([1]);
    expect(await name()).toBe("Laptop Name");
  });
});

describe("bot identity", () => {
  it("resolves a Bot actor and its commits to one row in a single batch", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors (github_id, login, is_bot) VALUES (49699333, 'dependabot[bot]', 1)",
    ).run();
    const resolver = await ContributorResolver.load(env.DB);
    const statements: D1PreparedStatement[] = [];
    const asPrAuthor = await resolver.resolve(
      env.DB,
      actorFrom({
        login: "dependabot",
        __typename: "Bot",
        databaseId: 49699333,
      }),
      "2026-01-10T10:00:00Z",
      statements,
    );
    const asCommitAuthor = await resolver.resolve(
      env.DB,
      {
        githubId: 49699333,
        login: "dependabot[bot]",
        displayName: "dependabot[bot]",
        avatarUrl: null,
        typename: "User",
        email: null,
      },
      "2026-01-10T10:05:00Z",
      statements,
    );
    await env.DB.batch(statements);
    expect(asPrAuthor).toBe("dependabot[bot]");
    expect(asCommitAuthor).toBe("dependabot[bot]");
    const rows = await env.DB.prepare(
      "SELECT login FROM contributors WHERE github_id = 49699333",
    ).all();
    expect(rows.results).toEqual([{ login: "dependabot[bot]" }]);
  });

  it("keeps a known contributor's login when a stale noreply email names them", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors (github_id, login) VALUES (2002, 'bob-renamed')",
    ).run();
    const resolver = await ContributorResolver.load(env.DB);
    const statements: D1PreparedStatement[] = [];
    const login = await resolver.resolve(
      env.DB,
      {
        githubId: null,
        login: null,
        displayName: "Bob",
        avatarUrl: null,
        typename: null,
        email: "2002+bob@users.noreply.github.com",
      },
      "2026-01-10T10:00:00Z",
      statements,
    );
    await env.DB.batch(statements);
    expect(login).toBe("bob-renamed");
  });
});

// Regression: a run that committed pages and then hit GitHub's rate limit
// stopped without rebuilding rollups or moving the cache generation, and the
// next run's overlap re-read wrote nothing new, so neither did it.
describe("a quiet contributor's rename", () => {
  afterEach(() => currentLogins.clear());

  it("reaches the stored login by account id, keeps the row, and refuses a login another row holds", async () => {
    orgReposResponse = orgRepos;
    await runSync(env, "admin");
    const rows = () =>
      env.DB.prepare(
        "SELECT id, github_id, login FROM contributors WHERE github_id IS NOT NULL ORDER BY id",
      ).all<{ id: number; github_id: number; login: string }>();
    const before = (await rows()).results;
    // A quiet account: no event in the recorded pages names it.
    await env.DB.prepare(
      "INSERT INTO contributors (github_id, login, is_bot) VALUES (900001, 'old-name', 0)",
    ).run();
    currentLogins.set(900001, "new-name");
    const generation = await env.CACHE.get("cache:gen");
    const sweep = async () => {
      const start = Date.parse("2027-01-01T00:00:00Z");
      const resolver = await ContributorResolver.load(env.DB);
      for (let turn = 0; turn < resolver.accounts().length; turn++) {
        vi.setSystemTime(start + turn * 60000);
        await runSync(env, "cron");
      }
      vi.useRealTimers();
    };
    await sweep();
    const after = (await rows()).results;
    expect(after.find((r) => r.github_id === 900001)!.login).toBe("new-name");
    expect(after.filter((r) => r.github_id !== 900001)).toEqual(before);
    expect(await env.CACHE.get("cache:gen")).not.toBe(generation);

    // Bob's commits carry only his id, so the run that renames him must find
    // his row by the new login when it re-reads them.
    currentLogins.set(2002, "bobby");
    await sweep();
    expect(
      (await rows()).results.find((r) => r.github_id === 2002)!.login,
    ).toBe("bobby");
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sync_runs WHERE status != 'ok'",
      ).first(),
    ).toEqual({ n: 0 });

    currentLogins.set(900001, before[0].login);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await sweep();
    expect(
      (await rows()).results.find((r) => r.github_id === 900001)!.login,
    ).toBe("new-name");
    expect(logged.mock.calls.flat().join()).toContain("login_refresh_failed");
  });
});

describe("a run stopped by GitHub's rate limit", () => {
  it("rebuilds the rollups and moves the cache generation for the pages it committed", async () => {
    orgReposResponse = orgRepos;
    rateLimitPrs = true;
    try {
      await env.CACHE.put("cache:gen", "before-stop");
      const result = await runSync(env, "cron");
      expect(result.eventsWritten).toBeGreaterThan(0);
      expect(await env.CACHE.get("cache:gen")).not.toBe("before-stop");
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS n FROM daily_rollups").first(
          "n",
        ),
      ).toBeGreaterThan(0);
      const run = await env.DB.prepare(
        "SELECT status, detail FROM sync_runs ORDER BY id DESC LIMIT 1",
      ).first<{ status: string; detail: string }>();
      expect(run!.status).toBe("ok");
      expect(JSON.parse(run!.detail).error).toMatch(/^RateLimited/);
    } finally {
      rateLimitPrs = false;
    }
  });
});

describe("stale-run guard", () => {
  it("retains a cleanup marker and cache generation when summary reconciliation fails", async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO repos VALUES ('quiet', 'rock', 0, ?, ?)",
      ).bind(now, now),
      env.DB.prepare(
        "INSERT INTO contributors (id, login) VALUES (1, 'alice')",
      ),
      env.DB.prepare(
        "INSERT INTO activity_events (contributor_id, type, external_id, occurred_at) VALUES (1, 'commit', 'kept', ?)",
      ).bind(now),
      // An existing cleanup must remove this vanished bucket. Fail after
      // its replacement aggregate has been upserted to exercise rollback.
      env.DB.prepare(
        "INSERT INTO daily_rollups VALUES ('entropylab', '2020-01-01', 1, 'pr', 1, 1)",
      ),
      env.DB.prepare(
        `CREATE TRIGGER fail_cleanup_delete BEFORE DELETE ON daily_rollups
         BEGIN SELECT RAISE(ABORT, 'injected cleanup failure'); END`,
      ),
    ]);
    await env.CACHE.put("cache:gen", "before-failed-cleanup");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runSync(env, "cron")).rejects.toThrow(
      "injected cleanup failure",
    );
    expect(await env.CACHE.get("cache:gen")).toBe("before-failed-cleanup");
    expect(
      await env.DB.prepare(
        "SELECT 1 FROM sync_state WHERE source = 'foundry_cleanup'",
      ).first(),
    ).not.toBeNull();
    // Rolled back to before the cleanup: the stale bucket, and the commit's
    // own, which migration 0012's triggers wrote with the event.
    expect(
      (
        await env.DB.prepare(
          "SELECT day, type, count FROM daily_rollups ORDER BY day",
        ).all()
      ).results,
    ).toEqual([
      { day: "2020-01-01", type: "pr", count: 1 },
      { day: now.slice(0, 10), type: "commit", count: 1 },
    ]);
    await env.DB.prepare("DROP TRIGGER fail_cleanup_delete").run();
    const retry = await runSync(env, "cron");
    expect(retry).toMatchObject({
      skipped: false,
      done: true,
      eventsWritten: 0,
    });
    expect(
      await env.DB.prepare(
        "SELECT 1 FROM sync_state WHERE source = 'foundry_cleanup'",
      ).first(),
    ).toBeNull();
    expect(
      (await env.DB.prepare("SELECT day, type, count FROM daily_rollups").all())
        .results,
    ).toEqual([{ day: now.slice(0, 10), type: "commit", count: 1 }]);
    expect(await env.CACHE.get("cache:gen")).not.toBe("before-failed-cleanup");
  });

  it("records initialization failures and recovers on the next attempt", async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      // Migration 0013's one-time re-walk would clear the cursor this test
      // follows; it has its own test above.
      env.DB.prepare(
        "DELETE FROM sync_state WHERE repo = '*' AND source = 'landed_rewalk'",
      ),
      env.DB.prepare(
        `INSERT INTO sync_runs (kind, started_at, finished_at, status, detail)
         VALUES ('incremental', ?, ?, 'ok', '{"trigger":"cron"}')`,
      ).bind(now, now),
      env.DB.prepare(
        `INSERT INTO sync_state VALUES
         ('entropylab', 'commits', '{"phase":"incremental","since":"2026-01-07T12:00:00Z"}', ?)`,
      ).bind(now),
    ]);
    orgReposResponse = {
      errors: [{ type: "FORBIDDEN", message: "discovery unavailable" }],
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runSync(env, "cron")).rejects.toThrow("discovery unavailable");
    const health = (await (await handleHealth(env)).json()) as any;
    expect(health.last_run).toMatchObject({
      status: "error",
      detail: { trigger: "cron", phase: "initializing", eventsWritten: 0 },
    });
    expect(health.last_run.detail.error).toContain("discovery unavailable");
    expect(health.last_run.finished_at).not.toBeNull();
    expect(health.freshness).toMatchObject({ healthy: false, stale: false });
    expect(health.sync_state["entropylab/commits"].cursor).toEqual({
      phase: "incremental",
      since: "2026-01-07T12:00:00Z",
    });
    expect(logged).toHaveBeenCalledOnce();

    orgReposResponse = orgRepos;
    const next = await runSync(env, "cron");
    expect(next.skipped).toBe(false);
    expect(next.done).toBe(true);
    const recovered = (await (await handleHealth(env)).json()) as any;
    expect(recovered.last_run.status).toBe("ok");
    expect(recovered.freshness.healthy).toBe(true);
  });

  it("atomically admits only one of simultaneous triggers", async () => {
    orgReposResponse = orgRepos;
    const results = await Promise.all([
      runSync(env, "cron"),
      runSync(env, "admin"),
    ]);
    expect(results.filter((r) => r.skipped)).toHaveLength(1);
    expect(results.filter((r) => r.done)).toHaveLength(1);
    const rows = await env.DB.prepare("SELECT status FROM sync_runs").all();
    expect(rows.results).toEqual([{ status: "ok" }]);
  });

  it("finalizes Foundry cleanup after an old run, even when the next sync is quiet", async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO sync_runs (kind, started_at, status) VALUES ('incremental', ?, 'running')",
      ).bind(now),
      // No active repos or GitHub pages in this run: only the pending
      // migration can repair rollups left behind by the old partial run.
      env.DB.prepare(
        "INSERT INTO repos VALUES ('bananapayserver', 'main', 0, ?, ?)",
      ).bind(now, now),
      env.DB.prepare(
        "INSERT INTO contributors (id, login) VALUES (1, 'alice')",
      ),
      env.DB.prepare(
        `INSERT INTO activity_events (repo, contributor_id, type, external_id, occurred_at)
         VALUES ('bananapayserver', 1, 'commit', 'earlier-page', ?)`,
      ).bind(now),
      // The old invocation held these in memory before migration and wrote
      // them afterward. It can use the canonical name and still be stale.
      env.DB.prepare(
        `INSERT INTO sync_state VALUES
         ('lightningfoundry', 'commits', '{"phase":"incremental"}', ?),
         ('*', 'rotation', '"LightningFactory"', ?)`,
      ).bind(now, now),
    ]);
    const pending = () =>
      env.DB.prepare(
        "SELECT * FROM sync_state WHERE source = 'foundry_cleanup'",
      ).first();
    expect(await pending()).not.toBeNull();
    expect((await runSync(env, "cron")).skipped).toBe(true);
    expect(await pending()).not.toBeNull();
    // The page's bucket came with its event (migration 0012's triggers), so
    // only the stale cursors are left for the cleanup to repair.
    expect(
      (await env.DB.prepare("SELECT repo, count FROM daily_rollups").all())
        .results,
    ).toEqual([{ repo: "bananapayserver", count: 1 }]);

    await env.DB.prepare("UPDATE sync_runs SET status = 'error'").run();
    await env.CACHE.put("cache:gen", "before-cleanup");
    const result = await runSync(env, "cron");
    expect(result.done).toBe(true);
    expect(result.eventsWritten).toBe(0);
    expect(await pending()).toBeNull();
    expect(
      (
        await env.DB.prepare(
          "SELECT * FROM sync_state WHERE source != 'rollups_checked'",
        ).all()
      ).results,
    ).toHaveLength(0);
    expect(
      (await env.DB.prepare("SELECT repo, count FROM daily_rollups").all())
        .results,
    ).toEqual([{ repo: "bananapayserver", count: 1 }]);
    expect(await env.CACHE.get("cache:gen")).not.toBe("before-cleanup");
  });

  it("skips while a fresh run is active and reclaims a stale one", async () => {
    const minutesAgo = (m: number) =>
      new Date(Date.now() - m * 60000).toISOString();
    const row = await env.DB.prepare(
      "INSERT INTO sync_runs (kind, started_at, status) VALUES ('incremental', ?, 'running') RETURNING id",
    )
      .bind(minutesAgo(1))
      .first<{ id: number }>();
    expect((await runSync(env, "cron")).skipped).toBe(true);

    await env.DB.prepare("UPDATE sync_runs SET started_at = ? WHERE id = ?")
      .bind(minutesAgo(6), row!.id)
      .run();
    const result = await runSync(env, "cron");
    expect(result.skipped).toBe(false);
    const stale = await env.DB.prepare(
      "SELECT status, detail FROM sync_runs WHERE id = ?",
    )
      .bind(row!.id)
      .first<{ status: string; detail: string }>();
    expect(stale!.status).toBe("error");
    expect(stale!.detail).toContain("[marked stale]");
  });
});

describe("account rename identity safety", () => {
  const actor = (githubId: number | null, login: string | null) => ({
    githubId,
    login,
    displayName: null,
    avatarUrl: null,
    typename: "User",
    email: null,
  });
  const resolve = async (
    resolver: ContributorResolver,
    githubId: number | null,
    login: string | null,
    at = "2026-11-04T03:00:00Z",
  ) => {
    const statements: D1PreparedStatement[] = [];
    const name = await resolver.resolve(
      env.DB,
      actor(githubId, login),
      at,
      statements,
    );
    await env.DB.batch(statements);
    return name;
  };
  it("plain noreply and login-only case variants retain the existing contributor and event attribution", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors(id,github_id,login) VALUES(7,2002,'MixedCase')",
    ).run();
    const resolver = await ContributorResolver.load(env.DB);
    const statements: D1PreparedStatement[] = [];
    const name = await resolver.resolve(
      env.DB,
      { ...actor(null, null), email: "mixedcase@users.noreply.github.com" },
      "2026-11-04T03:00:00Z",
      statements,
    );
    expect(name).toBe("MixedCase");
    statements.push(
      env.DB.prepare(
        "INSERT INTO activity_events(repo,contributor_id,type,external_id,occurred_at,payload) VALUES('entropylab',(SELECT id FROM contributors WHERE login=?),'commit','plain-noreply','2026-11-04T03:00:00Z','{}')",
      ).bind(name),
    );
    await env.DB.batch(statements);
    expect(await resolve(resolver, null, "MIXEDCASE")).toBe("MixedCase");
    expect(
      await env.DB.prepare(
        "SELECT contributor_id FROM activity_events WHERE external_id='plain-noreply'",
      ).first("contributor_id"),
    ).toBe(7);
    expect(
      (
        await env.DB.prepare(
          "SELECT id,github_id,login FROM contributors",
        ).all()
      ).results,
    ).toEqual([{ id: 7, github_id: 2002, login: "MixedCase" }]);
    await expect(resolve(resolver, 99, "mixedcase")).rejects.toThrow(
      "identity collision",
    );
    expect(await resolve(resolver, 2002, "MIXEDCASE")).toBe("MIXEDCASE");
    expect(await resolve(resolver, null, "mixedcase")).toBe("MIXEDCASE");
  });
  it("refuses migration on existing case-variant rows without changing history, then accepts a reviewed repair", async () => {
    await env.DB.batch([
      env.DB.prepare("DROP TRIGGER contributor_identity_insert"),
      env.DB.prepare("DROP TRIGGER contributor_identity_update"),
      env.DB.prepare("DROP TABLE contributor_login_history"),
      env.DB.prepare("DROP INDEX contributors_login_nocase"),
      env.DB.prepare(
        "INSERT INTO contributors(id,github_id,login) VALUES(7,2002,'MixedCase'),(8,99,'mixedcase')",
      ),
      env.DB.prepare(
        "INSERT INTO activity_events(repo,contributor_id,type,external_id,occurred_at,payload) VALUES('entropylab',7,'commit','first','2026-11-01T00:00:00Z','{}'),('entropylab',8,'commit','second','2026-11-01T00:00:00Z','{}')",
      ),
    ]);
    const before = await env.DB.prepare(
      "SELECT * FROM activity_events ORDER BY id",
    ).all();
    const rollups = await env.DB.prepare(
      "SELECT * FROM daily_rollups ORDER BY contributor_id",
    ).all();
    const migration = env.TEST_MIGRATIONS.find((m) =>
      m.name.startsWith("0011_"),
    )!;
    await expect(
      env.DB.batch(migration.queries.map((q) => env.DB.prepare(q))),
    ).rejects.toThrow("UNIQUE constraint failed");
    expect(
      await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE name='contributor_login_history'",
      ).first(),
    ).toBeNull();
    await expect(ContributorResolver.load(env.DB)).rejects.toThrow(
      "Case-variant contributor rows require review",
    );
    expect(
      (
        await env.DB.prepare(
          "SELECT id,github_id,login FROM contributors ORDER BY id",
        ).all()
      ).results,
    ).toEqual([
      { id: 7, github_id: 2002, login: "MixedCase" },
      { id: 8, github_id: 99, login: "mixedcase" },
    ]);
    // Fixture for an independently verified second account's current login;
    // production repair requires the documented backup and operator review.
    await env.DB.prepare(
      "UPDATE contributors SET login='OtherAccount' WHERE id=8",
    ).run();
    await env.DB.batch(migration.queries.map((q) => env.DB.prepare(q)));
    const resolver = await ContributorResolver.load(env.DB);
    expect(await resolve(resolver, null, "mixedcase")).toBe("MixedCase");
    expect(await resolve(resolver, 99, "OtherAccount")).toBe("OtherAccount");
    expect(
      (await env.DB.prepare("SELECT * FROM activity_events ORDER BY id").all())
        .results,
    ).toEqual(before.results);
    expect(
      (
        await env.DB.prepare(
          "SELECT * FROM daily_rollups ORDER BY contributor_id",
        ).all()
      ).results,
    ).toEqual(rollups.results);
  });
  it("rejects a claimant first and stale resolver races without transferring existing contributions", async () => {
    const stale = await ContributorResolver.load(env.DB);
    await env.DB.prepare(
      "INSERT INTO contributors(github_id,login) VALUES(185141343,'Bitcoin-Bill')",
    ).run();
    const resolver = await ContributorResolver.load(env.DB);
    await expect(resolve(resolver, 99, "bitcoin-bill")).rejects.toThrow(
      "identity collision",
    );
    await expect(resolve(stale, 99, "Bitcoin-Bill")).rejects.toThrow(
      "identity collision",
    );
    expect(
      await env.DB.prepare(
        "SELECT github_id FROM contributors WHERE login='Bitcoin-Bill'",
      ).first("github_id"),
    ).toBe(185141343);
    await resolve(resolver, 185141343, "Bitclank-Bill");
    await resolve(resolver, 99, "Bitcoin-Bill");
    expect(
      (
        await env.DB.prepare(
          "SELECT github_id,login FROM contributors ORDER BY github_id",
        ).all()
      ).results,
    ).toEqual([
      { github_id: 99, login: "Bitcoin-Bill" },
      { github_id: 185141343, login: "Bitclank-Bill" },
    ]);
  });
  it("a rename preserves row identity, events, rollups and unrelated contributors", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors(id,github_id,login) VALUES(7,185141343,'Bitcoin-Bill'),(8,99,'other')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO activity_events(repo,contributor_id,type,external_id,occurred_at,payload) VALUES('entropylab',7,'commit','historical','2026-11-01T00:00:00Z','{}')",
    ).run();
    const before = await env.DB.prepare("SELECT * FROM activity_events").all();
    const rollups = await env.DB.prepare("SELECT * FROM daily_rollups").all();
    await resolve(
      await ContributorResolver.load(env.DB),
      185141343,
      "Bitclank-Bill",
    );
    expect(
      (await env.DB.prepare("SELECT * FROM activity_events").all()).results,
    ).toEqual(before.results);
    expect(
      (await env.DB.prepare("SELECT * FROM daily_rollups").all()).results,
    ).toEqual(rollups.results);
    expect(
      await env.DB.prepare(
        "SELECT id FROM contributors WHERE login='Bitclank-Bill'",
      ).first("id"),
    ).toBe(7);
    expect(
      await env.DB.prepare("SELECT login FROM contributors WHERE id=8").first(
        "login",
      ),
    ).toBe("other");
  });
  it("an occupied destination aborts rather than merging unverifiable duplicate identities", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors(github_id,login) VALUES(185141343,'Bitcoin-Bill'),(99,'Bitclank-Bill')",
    ).run();
    await expect(
      resolve(
        await ContributorResolver.load(env.DB),
        185141343,
        "Bitclank-Bill",
      ),
    ).rejects.toThrow("identity collision");
    await expect(
      env.DB.prepare(
        "UPDATE contributors SET github_id=99 WHERE github_id=185141343",
      ).run(),
    ).rejects.toThrow("identity collision");
  });
  it("does not adopt an unverified login-only row or edit historical evidence", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors(login) VALUES('Bitcoin-Bill')",
    ).run();
    await expect(
      resolve(
        await ContributorResolver.load(env.DB),
        185141343,
        "Bitcoin-Bill",
      ),
    ).rejects.toThrow("identity collision");
    await expect(
      env.DB.prepare(
        "UPDATE contributors SET github_id=185141343 WHERE login='Bitcoin-Bill'",
      ).run(),
    ).rejects.toThrow("identity collision");
    await env.DB.prepare(
      "INSERT INTO contributors(github_id,login) VALUES(185141343,'Bitclank-Bill')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO contributor_login_history(login,github_id,valid_before) VALUES('Bitcoin-Bill',185141343,'2026-11-04T02:00:00Z')",
    ).run();
    await expect(
      env.DB.prepare("DELETE FROM contributor_login_history").run(),
    ).rejects.toThrow("requires review");
    await expect(
      env.DB.prepare(
        "UPDATE contributor_login_history SET valid_before='2026-11-05T00:00:00Z'",
      ).run(),
    ).rejects.toThrow("requires review");
    expect(
      await env.DB.prepare(
        "SELECT github_id FROM contributors WHERE login='Bitcoin-Bill'",
      ).first("github_id"),
    ).toBeNull();
  });
  it("reviewed historical cutoff maps only missing-ID events; new claims and stale numeric noreply authors remain distinct", async () => {
    await env.DB.prepare(
      "INSERT INTO contributors(github_id,login) VALUES(185141343,'Bitclank-Bill'),(99,'Bitcoin-Bill')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO contributor_login_history(login,github_id,valid_before) VALUES('Bitcoin-Bill',185141343,'2026-11-04T02:00:00Z')",
    ).run();
    const resolver = await ContributorResolver.load(env.DB);
    expect(
      await resolve(resolver, null, "BITCOIN-BILL", "2026-11-03T00:00:00Z"),
    ).toBe("Bitclank-Bill");
    expect(await resolve(resolver, 99, "Bitcoin-Bill")).toBe("Bitcoin-Bill");
    await expect(resolve(resolver, null, "Bitcoin-Bill")).rejects.toThrow(
      "Unverified historical",
    );
    const statements: D1PreparedStatement[] = [];
    expect(
      await resolver.resolve(
        env.DB,
        {
          ...actor(null, null),
          email: "185141343+Bitcoin-Bill@users.noreply.github.com",
        },
        "2026-11-03T00:00:00Z",
        statements,
      ),
    ).toBe("Bitclank-Bill");
    // Nothing about the row changes, so nothing is sent.
    expect(statements).toEqual([]);
    expect(
      await env.DB.prepare(
        "SELECT login FROM contributors WHERE github_id=185141343",
      ).first("login"),
    ).toBe("Bitclank-Bill");
  });
});
