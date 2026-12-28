// The public activity clock is the only thing a pre-PR push can change.
// Exercise the scheduled sync, real D1 rollups and cached HTTP response together.
import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runSync } from "../src/sync/run";
import commits from "./fixtures/graphql/commits-page.json";
import prs from "./fixtures/graphql/prs-page.json";
import issues from "./fixtures/graphql/issues-page.json";
import comments from "./fixtures/graphql/commit-comments.json";

const enabled = () => ({ ...env, OBL_FORK_ACTIVITY: "1" });
const stats = async (bindings: Env = enabled()) => {
  const res = await worker.fetch(
    new Request("https://oogatron.test/v2/stats"),
    bindings,
  );
  expect(res.status).toBe(200);
  const { meta, ...body } = await res.json<any>();
  expect(meta.schema_version).toBe(3);
  return body;
};
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60000).toISOString();
const commit = (
  oid: string,
  committedDate: string,
  id = "alice",
  parents = 1,
) => ({
  oid,
  committedDate,
  author: { user: { id } },
  parents: { totalCount: parents },
});
const end = { hasNextPage: false, endCursor: null };
let pushedAt: string, remaining: number, fail: boolean;
let pages: ReturnType<typeof commit>[][],
  queries: string[],
  cursors: (string | null)[];
let currentCommits: typeof commits;
beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const api = fetchMock.get("https://api.github.com");
  api
    .intercept({ path: /^\/user\/\d+$/, method: "GET" })
    .reply(404, "")
    .persist();
  api
    .intercept({ path: "/graphql", method: "POST" })
    .reply(200, (opts) => {
      const { query, variables } = JSON.parse(String(opts.body));
      const op = query.match(/query (\w+)/)[1];
      queries.push(op);
      if (op === "Commits") return currentCommits;
      if (op === "PRs") return prs;
      if (op === "Issues") return issues;
      if (op === "CommitComments") return comments;
      if (op === "OblForks") {
        if (fail)
          return { errors: [{ type: "RATE_LIMITED", message: "limited" }] };
        const fork = {
          id: "renamed",
          pushedAt,
          owner: { id: "alice", databaseId: 1001 },
        };
        return {
          data: {
            rateLimit: { remaining },
            repository: {
              id: "upstream",
              forks: {
                pageInfo: end,
                nodes: [
                  fork,
                  null,
                  { ...fork, id: "pending", pushedAt: ago(-1) },
                  { ...fork, owner: {} },
                  { ...fork, owner: { id: "unknown", databaseId: 7654321 } },
                  { ...fork, owner: { id: "robot", databaseId: 9876543 } },
                ],
              },
            },
          },
        };
      }
      if (op === "OblForkBranches") {
        cursors.push(variables.after);
        const i = variables.after ? 1 : 0;
        const pageInfo =
          i + 1 < pages.length ? { hasNextPage: true, endCursor: "more" } : end;
        return {
          data: {
            rateLimit: { remaining },
            node: {
              visibility: "PUBLIC",
              parent: { id: "upstream" },
              owner: { id: "alice" },
              refs: {
                pageInfo,
                nodes: [
                  { target: { history: { nodes: [] } } },
                  { target: { history: { nodes: pages[i] } } },
                ],
              },
            },
          },
        };
      }
      throw new Error(op);
    })
    .persist();
});

beforeEach(async () => {
  queries = [];
  cursors = [];
  remaining = 4900;
  fail = false;
  pushedAt = ago(1);
  currentCommits = structuredClone(commits);
  pages = [[]];
  await env.DB.prepare(
    "INSERT INTO repos VALUES ('oogaboogaland', 'rock', 1, ?, ?)",
  )
    .bind(pushedAt, pushedAt)
    .run();
  await env.DB.prepare(
    "INSERT INTO contributors (login,github_id,is_bot) VALUES ('robot',9876543,1)",
  ).run();
  await runSync(env, "cron");
  expect(queries).not.toContain("OblForks");
});
afterEach(() => {
  vi.restoreAllMocks();
  fetchMock.assertNoPendingInterceptors();
});

it("wakes only the owner on a later branch page, with identical boards, counts and membership through a retry and merge", async () => {
  const before = await stats(env);
  const own = commit("new-patch", ago(9));
  pages = [
    [
      commit("sync", ago(3), "alice", 2),
      commit("other", ago(2), "other"),
      commit("future", ago(-5)),
    ],
    [own],
  ];
  expect((await runSync(enabled(), "cron")).budgetSpent).toBeLessThanOrEqual(
    40,
  );
  expect(await stats()).toEqual({ ...before, obl_fork_activity: [] });
  const generation = await env.CACHE.get("cache:gen");
  await runSync(enabled(), "cron");
  expect(cursors).toEqual([null, "more"]);
  expect(await env.CACHE.get("cache:gen")).not.toBe(generation);
  const after = {
    ...before,
    obl_fork_activity: [{ login: "alice", last_seen_at: own.committedDate }],
  };
  expect(await stats()).toEqual(after);
  expect(await stats(env)).toEqual(before);
  await runSync(enabled(), "cron");
  expect(cursors).toHaveLength(2);
  pushedAt = ago(0);
  pages = [[own]];
  await runSync(enabled(), "cron");
  expect(await stats()).toEqual(after);
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) FROM activity_events WHERE external_id = 'new-patch'",
    ).first("COUNT(*)"),
  ).toBe(0);
  // The very same SHA arriving on rock takes exactly its normal credit.
  const history = currentCommits.data.repository.ref.target.history.nodes;
  history.push({
    ...history[0],
    oid: own.oid,
    committedDate: own.committedDate,
    messageHeadline: "the new work",
  });
  await runSync(enabled(), "cron");
  expect((await stats()).totals.commits).toBe(before.totals.commits + 1);
  expect((await stats(env)).totals.commits).toBe(before.totals.commits + 1);
});

it("ignores a copied upstream SHA, leaves headroom for org work and preserves the last good reading on failure", async () => {
  const upstream = currentCommits.data.repository.ref.target.history.nodes[0];
  pages = [[commit(upstream.oid, ago(5))]];
  remaining = 100;
  await runSync(enabled(), "cron");
  expect(cursors).toEqual([]);
  remaining = 4000;
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([]);
  const own = commit("local", ago(4));
  pushedAt = ago(0);
  pages = [[own]];
  await runSync(enabled(), "cron");
  const before = await stats();
  expect(before.obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: own.committedDate },
  ]);
  fail = true;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await runSync(enabled(), "cron");
  expect(result.done).toBe(true);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("fork_sync_failed"),
  );
  expect(await stats()).toEqual(before);
});
