// The public activity clock is the only thing a pre-PR push can change.
// Exercise the scheduled sync, real D1 rollups and cached HTTP response together.
import {
  env,
  fetchMock,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runSync } from "../src/sync/run";
import commits from "./fixtures/graphql/commits-page.json";
import prs from "./fixtures/graphql/prs-page.json";
import issues from "./fixtures/graphql/issues-page.json";
import comments from "./fixtures/graphql/commit-comments.json";

const enabled = () => ({
  ...env,
  OBL_FORK_ACTIVITY: "1",
  TOB_FORK_ACTIVITY: "0",
});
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
const zero = "0".repeat(40);
const push = (
  after: string,
  timestamp: string,
  before = zero,
  activity_type = before === zero ? "branch_creation" : "push",
  actor = 1001,
) => ({
  id: ++sequence,
  ref: "refs/heads/topic",
  actor: { id: actor },
  timestamp,
  before,
  after,
  activity_type,
});
let pushedAt: string,
  remaining: number,
  fail: boolean,
  failActivity: boolean,
  sequence: number;
let events: ReturnType<typeof push>[],
  histories: Record<string, ReturnType<typeof commit>[]>,
  queries: string[];
let currentCommits: typeof commits;
let walkEndsAt: number | undefined;
let projectAt: string;
const expanded = () => ({ ...enabled(), TOB_FORK_ACTIVITY: "1" });
beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const api = fetchMock.get("https://api.github.com");
  api
    .intercept({ path: /^\/user\/\d+$/, method: "GET" })
    .reply(404, "")
    .persist();
  api
    .intercept({
      path: "/repositories/42/activity?per_page=100",
      method: "GET",
    })
    .reply(() => {
      queries.push("activity");
      return {
        statusCode: failActivity ? 503 : 200,
        data: JSON.stringify(events),
      };
    })
    .persist();
  api
    .intercept({ path: "/graphql", method: "POST" })
    .reply(200, (opts) => {
      const { query, variables } = JSON.parse(String(opts.body));
      const op = query.match(/query (\w+)/)[1];
      queries.push(op);
      if (op === "Commits") {
        if (walkEndsAt !== undefined) {
          vi.setSystemTime(walkEndsAt);
          walkEndsAt = undefined;
        }
        return currentCommits;
      }
      if (op === "PRs") return prs;
      if (op === "Issues") return issues;
      if (op === "CommitComments") return comments;
      if (op === "OblForks") {
        if (variables.name !== "oogaboogaland") {
          queries[queries.length - 1] = "list:" + variables.name;
          const fork = {
            id: "other-fork",
            databaseId: 42,
            pushedAt: projectAt,
            owner: { id: "alice", databaseId: 1001 },
          };
          return {
            data: {
              rateLimit: { remaining },
              repository: {
                id: "project",
                forks: {
                  pageInfo: end,
                  nodes: [
                    fork,
                    { ...fork, owner: { id: "robot", databaseId: 9876543 } },
                    { ...fork, owner: { id: "unknown", databaseId: 7654321 } },
                  ],
                },
              },
            },
          };
        }
        if (fail)
          return { errors: [{ type: "RATE_LIMITED", message: "limited" }] };
        const fork = {
          id: "renamed",
          databaseId: 42,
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
      if (op === "OblForkPushes") {
        const heads = Object.fromEntries(
          [...query.matchAll(/(c\d+): object\(oid: "([0-9a-f]+)"\)/g)].map(
            ([, alias, oid]) => [
              alias,
              histories[oid] ? { history: { nodes: histories[oid] } } : null,
            ],
          ),
        );
        return {
          data: {
            rateLimit: { remaining },
            node: {
              visibility: "PUBLIC",
              parent: {
                id: variables.fork === "other-fork" ? "project" : "upstream",
              },
              owner: { id: "alice" },
              ...heads,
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
  sequence = 0;
  events = [];
  histories = {};
  failActivity = false;
  remaining = 4900;
  fail = false;
  pushedAt = ago(3);
  projectAt = ago(2);
  currentCommits = structuredClone(commits);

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
  walkEndsAt = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  fetchMock.assertNoPendingInterceptors();
});

it("starts the hour on the first branch push of an old commit and leaves all counts alone until merge", async () => {
  const before = await stats(env);
  const own = commit("1".repeat(40), ago(60 * 24 * 45));
  const first = push(own.oid, pushedAt);
  events = [first];
  histories[own.oid] = [own];
  const generation = await env.CACHE.get("cache:gen");
  expect((await runSync(enabled(), "cron")).budgetSpent).toBeLessThanOrEqual(
    40,
  );
  expect(await env.CACHE.get("cache:gen")).not.toBe(generation);
  const after = {
    ...before,
    obl_fork_activity: [{ login: "alice", last_seen_at: first.timestamp }],
  };
  expect(await stats()).toEqual(after);
  expect(await stats(env)).toEqual(before);
  await runSync(enabled(), "cron");
  expect(queries.filter((q) => q === "activity")).toHaveLength(1);
  // Even when the original event has left the activity page, copying
  // its head to a different branch must not start another hour.
  pushedAt = ago(1);
  events = [{ ...push(own.oid, pushedAt), ref: "refs/heads/duplicate" }];
  await runSync(enabled(), "cron");
  expect(await stats()).toEqual(after);
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) FROM activity_events WHERE external_id=?",
    )
      .bind(own.oid)
      .first("COUNT(*)"),
  ).toBe(0);
  const row = await env.DB.prepare("SELECT * FROM obl_fork_activity").first();
  expect(JSON.stringify(row)).not.toContain(own.oid);
  expect(JSON.stringify(row)).not.toContain("refs/heads");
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
  events = [push(upstream.oid, pushedAt)];
  histories[upstream.oid] = [commit(upstream.oid, ago(5))];
  remaining = 100;
  await runSync(enabled(), "cron");
  expect(queries).not.toContain("activity");
  remaining = 4000;
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([]);
  const own = commit("2".repeat(40), ago(4));
  pushedAt = ago(0);
  events.unshift(push(own.oid, pushedAt, upstream.oid));
  histories[own.oid] = [own];
  await runSync(enabled(), "cron");
  const before = await stats();
  expect(before.obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: pushedAt },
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

it("uses the right push across branches, later syncs, foreign work, deletions and copies in one poll", async () => {
  const base = commit("3".repeat(40), ago(600));
  const own = commit("4".repeat(40), ago(700));
  const other = commit("5".repeat(40), ago(5), "other");
  const merge = commit("6".repeat(40), ago(4), "alice", 2);
  const foreign = commit("7".repeat(40), ago(4));
  const first = push(own.oid, ago(30), base.oid);
  events = [
    push(zero, pushedAt, merge.oid, "branch_deletion"),
    push(own.oid, ago(4)),
    push(merge.oid, ago(5), other.oid),
    push(other.oid, ago(6), own.oid),
    push(foreign.oid, ago(7), zero, "branch_creation", 7654321),
    push("8".repeat(40), ago(-1)),
    { ...push("9".repeat(40), ago(8)), ref: "refs/tags/release" },
    first,
  ];
  histories = {
    [own.oid]: [own, base],
    [base.oid]: [base],
    [foreign.oid]: [foreign],
    [merge.oid]: [merge, own],
    [other.oid]: [other, own],
  };
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: first.timestamp },
  ]);
  // A later push of work committed even earlier still starts a fresh hour.
  const next = commit("a".repeat(40), ago(2000));
  histories[next.oid] = [next, own];
  pushedAt = ago(1);
  events.unshift(push(next.oid, pushedAt, own.oid, "force_push"));
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: pushedAt },
  ]);
});

it("revisits a legacy scan, preserving its reading through API failures and expiring from push time", async () => {
  const old = ago(120);
  await env.DB.prepare(
    "INSERT INTO obl_fork_activity (github_id,fork_id,pushed_at,checked_at,last_commit_at) VALUES(1001,'renamed',?,?,?)",
  )
    .bind(pushedAt, old, old)
    .run();
  const own = commit("b".repeat(40), old);
  events = [push(own.oid, pushedAt)];
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  failActivity = true;
  await runSync(enabled(), "cron");
  failActivity = false;
  await runSync(enabled(), "cron");
  expect(warn).toHaveBeenCalledTimes(2);
  expect((await stats()).obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: old },
  ]);
  histories[own.oid] = [own];
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: pushedAt },
  ]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 86400000);
  const { forkActivity } = await import("../src/sync/forks");
  expect(await forkActivity(env.DB)).toEqual([]);
});

it("does not wake the owner for an unchanged base, a sync merge or another pusher", async () => {
  const base = commit("c".repeat(40), ago(180));
  const sync = commit("d".repeat(40), ago(90), "alice", 2);
  const byOther = commit("e".repeat(40), ago(30));
  histories = {
    [base.oid]: [base],
    [sync.oid]: [sync, base],
    [byOther.oid]: [byOther, sync, base],
  };
  events = [
    push(byOther.oid, pushedAt, sync.oid, "push", 6789),
    push(sync.oid, ago(5), base.oid),
  ];
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([]);
});

it("includes a push during the ordinary walk and spends only one follow-up even after a shorter walk", async () => {
  const start = Date.now();
  vi.setSystemTime(start);
  walkEndsAt = start + 20000;
  const own = commit("e".repeat(40), ago(120));
  pushedAt = new Date(start + 15000).toISOString();
  histories[own.oid] = [own];
  events = [push("a".repeat(40), ago(-1)), push(own.oid, pushedAt)];
  const result = await runSync(enabled(), "cron");
  expect(result.budgetSpent).toBeLessThanOrEqual(40);
  expect((await stats()).obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: pushedAt },
  ]);
  events.shift();
  for (const elapsed of [70000, 130000, 190000]) {
    vi.setSystemTime(start + elapsed);
    await runSync(enabled(), "cron");
  }
  expect(queries.filter((q) => q === "OblForks")).toHaveLength(4);
  expect(queries.filter((q) => q === "activity")).toHaveLength(2);
  expect(queries.filter((q) => q === "OblForkPushes")).toHaveLength(2);
});

it("recovers a push that reached repository activity after the first poll", async () => {
  const own = commit("f".repeat(40), ago(360));
  pushedAt = ago(0);
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([]);
  histories[own.oid] = [own];
  events = [push(own.oid, pushedAt)];
  vi.setSystemTime(Date.parse(pushedAt) + 60000);
  await runSync(enabled(), "cron");
  expect((await stats()).obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: pushedAt },
  ]);
});

it("retains OBL's same-run push and follow-up ahead of another project, and spends only quiet turns there", async () => {
  const start = Date.now();
  vi.setSystemTime(start);
  await env.DB.prepare("INSERT INTO repos VALUES ('entropylab','rock',1,?,?)")
    .bind(pushedAt, pushedAt)
    .run();
  const own = commit("7".repeat(40), ago(300));
  const lab = commit("8".repeat(40), ago(200));
  histories[own.oid] = [own];
  histories[lab.oid] = [lab];
  const both = expanded();
  const tick = async (seconds: number) => {
    queries = [];
    vi.setSystemTime(start + seconds * 1000);
    const result = await runSync(both, "cron");
    expect(result.budgetSpent).toBeLessThanOrEqual(40);
    return queries.filter(
      (q) => q.startsWith("Obl") || q === "activity" || q.startsWith("list:"),
    );
  };
  walkEndsAt = start + 20000;
  pushedAt = new Date(start + 15000).toISOString();
  events = [push(own.oid, pushedAt)];
  const work = ["OblForks", "activity", "OblForkPushes"];
  expect(await tick(0)).toEqual(work);
  const original = await stats();
  expect(original.obl_fork_activity).toEqual([
    { login: "alice", last_seen_at: pushedAt },
  ]);
  expect(await tick(80)).toEqual(work);
  expect(await tick(140)).toEqual(["OblForks", "list:entropylab"]);
  // A fresh OBL update preempts a queued project without dropping it.
  pushedAt = new Date(start + 151000).toISOString();
  const second = commit("6".repeat(40), ago(160));
  histories[second.oid] = [second, own];
  events.unshift(push(second.oid, pushedAt, own.oid));
  expect(await tick(200)).toEqual(work);
  const updated = await stats();
  expect(updated).toEqual({
    ...original,
    obl_fork_activity: [{ login: "alice", last_seen_at: pushedAt }],
  });
  const generation = await env.CACHE.get("cache:gen");
  expect(await tick(260)).toEqual(work);
  events = [push(lab.oid, projectAt)];
  expect(await tick(320)).toEqual(work);
  expect(await env.CACHE.get("cache:gen")).toBe(generation);
  const visible = await stats(both);
  expect(visible).toEqual({
    ...updated,
    repo_fork_activity: [
      { login: "alice", repo: "entropylab", last_seen_at: projectAt },
    ],
  });
  expect(await stats()).toEqual(updated);
  expect(await tick(380)).toEqual(["OblForks", "list:entropylab"]);
  expect(await tick(440)).toEqual(["OblForks"]);
  expect(await tick(680)).toEqual(["OblForks", "list:entropylab"]);
  const rows = await env.DB.prepare("SELECT * FROM project_forks").all();
  expect(rows.results).toHaveLength(1);
  expect(JSON.stringify(rows.results)).not.toContain(lab.oid);
  expect(JSON.stringify(rows.results)).not.toContain("refs/heads");
});

it("rotates active projects, preserves verified times through failures and backs off near either limit", async () => {
  const { syncForks, forkActivity } = await import("../src/sync/forks");
  const { loadSyncState } = await import("../src/db/queries");
  const { Budget } = await import("../src/sync/budget");
  const names = ["bedrock", "bananapayserver"];
  const start = Date.now();
  vi.setSystemTime(start);
  for (const name of names)
    await env.DB.prepare("INSERT INTO repos VALUES (?,'rock',1,?,?)")
      .bind(name, pushedAt, pushedAt)
      .run();
  const tick = async (until = 45000) => {
    queries = [];
    const budget = new Budget(6);
    vi.setSystemTime(Date.now() + 60000);
    try {
      await syncForks(
        expanded(),
        budget,
        await loadSyncState(env.DB),
        names,
        Date.now() + until,
      );
      return queries;
    } finally {
      expect(budget.spent).toBeLessThanOrEqual(6);
    }
  };
  await tick(); // establish OBL
  expect(await tick(2000)).toEqual(["OblForks"]);
  remaining = 700;
  expect(await tick()).toEqual(["OblForks"]);
  remaining = 4000;
  expect(await tick()).toEqual(["OblForks", "list:bedrock"]);
  const own = commit("9".repeat(40), ago(70));
  histories[own.oid] = [own];
  events = [push(own.oid, projectAt)];
  await tick();
  const first = { repo: "bedrock", login: "alice", last_seen_at: projectAt };
  expect(await forkActivity(env.DB, true)).toEqual([first]);
  projectAt = ago(4);
  expect(await tick()).toEqual(["OblForks", "list:bananapayserver"]);
  events = [push(own.oid, projectAt)];
  await tick();
  expect(await forkActivity(env.DB, true)).toEqual(
    expect.arrayContaining([
      first,
      { ...first, repo: "bananapayserver", last_seen_at: projectAt },
    ]),
  );
  projectAt = ago(1);
  expect(await tick()).toEqual(["OblForks", "list:bedrock"]);
  failActivity = true;
  await expect(tick()).rejects.toThrow("GitHub activity unavailable");
  expect(await forkActivity(env.DB, true)).toContainEqual(first);
  failActivity = false;
  expect(await tick()).toEqual(["OblForks", "list:bananapayserver"]);
  await tick();
  expect(await tick()).toEqual(["OblForks", "list:bedrock"]);
  events = [push(own.oid, projectAt)];
  await tick();
  expect(await forkActivity(env.DB, true)).toContainEqual(first);
  vi.setSystemTime(start + 31 * 86400000);
  expect(await forkActivity(env.DB, true)).toEqual([]);
  await tick();
  expect(
    (await env.DB.prepare("SELECT * FROM project_forks").all()).results,
  ).toHaveLength(0);
});

it("allows two private blocks between controls, with no automatic publication on expiry", async () => {
  const { trialWindow, publishProjects } =
    await import("../src/sync/fork-trial");
  const at = Date.parse("2027-01-01T00:00:00.000Z");
  const bindings = {
    ...enabled(),
    TOB_FORK_ACTIVITY: "0",
    TOB_FORK_SHADOW_START: new Date(at).toISOString(),
  };
  const phase = (ms: number) => trialWindow(bindings, at + ms)?.shadow;
  expect(
    [-1, 0, 30 * 60000, 60 * 60000, 90 * 60000, 120 * 60000].map(phase),
  ).toEqual([undefined, false, true, true, false, undefined]);
  expect(publishProjects(bindings)).toBe(false);
  for (const invalid of [
    { ...bindings, TOB_FORK_SHADOW_START: "bad" },
    { ...bindings, TOB_FORK_SHADOW_START: "2027-02-31T00:00:00.000Z" },
    { ...bindings, OBL_FORK_ACTIVITY: "0" },
    { ...bindings, TOB_FORK_ACTIVITY: "1" },
  ]) {
    expect(trialWindow(invalid, at + 45 * 60000)).toBeUndefined();
    expect(publishProjects(invalid)).toBe(false);
  }
  expect(publishProjects(expanded())).toBe(true);
});

it("measures real project checks privately without changing any OBL responses, cache generation or health", async () => {
  const t = Date.now();
  vi.setSystemTime(t);
  const bindings = {
    ...enabled(),
    TOB_FORK_ACTIVITY: "0",
    TOB_FORK_SHADOW_START: ago(29),
  };
  await env.DB.prepare("INSERT INTO repos VALUES ('entropylab','rock',1,?,?)")
    .bind(ago(2), ago(2))
    .run();
  const tick = async (minute: number) => {
    vi.setSystemTime(t + minute * 60000);
    queries = [];
    expect((await runSync(bindings, "cron")).budgetSpent).toBeLessThanOrEqual(
      40,
    );
    const detail = await env.DB.prepare(
      "SELECT detail FROM sync_runs ORDER BY id DESC LIMIT 1",
    ).first<string>("detail");
    return JSON.parse(detail!).forkTrial;
  };
  pushedAt = ago(3);
  projectAt = ago(1.25);
  const own = commit("3".repeat(40), ago(90));
  histories[own.oid] = [own];
  events = [push(own.oid, pushedAt)];
  expect(await tick(0)).toMatchObject({
    shadow: false,
    task: "none",
    obl: "read",
    oblPushAgeMs: 180000,
  });
  const original = await stats();
  const generation = await env.CACHE.get("cache:gen");
  expect(await tick(1)).toMatchObject({
    shadow: true,
    task: "list",
    github: 1,
    projectRequests: 3,
    failed: false,
  });
  expect(queries).toContain("list:entropylab");
  const lab = commit("4".repeat(40), ago(100));
  histories[lab.oid] = [lab];
  events = [push(lab.oid, projectAt)];
  const reading = await tick(2);
  expect(reading).toMatchObject({
    task: "verify",
    shadow: true,
    github: 2,
    withinHour: true,
    failed: false,
  });
  expect(reading.rowsWritten).toBeGreaterThan(0);
  expect(reading.rowsRead).toBeGreaterThan(0);
  const privateRow = await env.DB.prepare(
    "SELECT last_push_at FROM project_forks",
  ).first("last_push_at");
  expect(privateRow).toBe(projectAt);
  expect(await env.CACHE.get("cache:gen")).toBe(generation);
  expect(await stats(bindings)).toEqual(original);
  const url = "https://oogatron.test/v2/stats";
  const hit = await worker.fetch(new Request(url), bindings);
  expect(hit.headers.get("x-oogatron-cache")).toBe("hit");
  // Seed the future public cache key with a real private row. Even a
  // configuration conflict must return OBL only on both a hit and miss.
  expect((await stats(expanded())).repo_fork_activity).toHaveLength(1);
  expect(await stats({ ...bindings, TOB_FORK_ACTIVITY: "1" })).toEqual(
    original,
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  for (let i = 0; i < 2; i++) {
    await env.CACHE.put("cache:gen", "sample-" + i);
    const context = createExecutionContext();
    const res = await worker.fetch(new Request(url), bindings, context);
    const { meta, ...body } = await res.json<any>();
    expect(body).toEqual(original);
    await waitOnExecutionContext(context);
    expect(await stats(bindings)).toEqual(original);
  }
  expect(log).toHaveBeenCalledOnce();
  const report = JSON.parse(log.mock.calls[0][0]);
  expect(report).toEqual({
    event: "fork_trial_payload",
    rows: 1,
    block: 1,
    bytes: expect.any(Number),
  });
  await env.DB.prepare(
    "INSERT INTO sync_state VALUES('entropylab','forks','123',?)",
  )
    .bind(ago(0))
    .run();
  const health = await worker.fetch(
    new Request("https://oogatron.test/v1/health"),
    bindings,
  );
  const status = await health.json<any>();
  expect(status.last_run.detail).not.toHaveProperty("forkTrial");
  expect(
    Object.keys(status.sync_state).filter((k) => k.includes("/fork")),
  ).toEqual([]);
  expect(JSON.stringify(status)).not.toContain(projectAt);
  // OBL still publishes during the trial and gets its own follow-up.
  pushedAt = ago(0.1);
  const fresh = commit("5".repeat(40), ago(180));
  histories[fresh.oid] = [fresh, own];
  events = [push(fresh.oid, pushedAt, own.oid)];
  expect(await tick(2.5)).toMatchObject({
    task: "none",
    obl: "read",
    oblPushAgeMs: 36000,
  });
  expect(await tick(3.5)).toMatchObject({ task: "none", obl: "follow-up" });
  expect(await stats(bindings)).toEqual({
    ...original,
    obl_fork_activity: [{ login: "alice", last_seen_at: pushedAt }],
  });
});

it("latches a failed private check off for the rest of the window while OBL continues", async () => {
  const t = Date.now();
  vi.setSystemTime(t);
  const bindings = {
    ...enabled(),
    TOB_FORK_ACTIVITY: "0",
    TOB_FORK_SHADOW_START: ago(31),
  };
  await env.DB.prepare("INSERT INTO repos VALUES ('entropylab','rock',1,?,?)")
    .bind(ago(1), ago(1))
    .run();
  const tick = async (minute: number) => {
    vi.setSystemTime(t + minute * 60000);
    queries = [];
    await runSync(bindings, "cron");
    return queries;
  };
  await tick(0);
  expect(await tick(1)).toContain("list:entropylab");
  failActivity = true;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await tick(2)).toContain("activity");
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("fork_sync_failed"),
  );
  failActivity = false;
  const after = await tick(3);
  expect(after).toContain("OblForks");
  expect(after).not.toContain("list:entropylab");
  expect(after).not.toContain("activity");
  const cursor = await env.DB.prepare(
    "SELECT cursor FROM sync_state WHERE source='fork_trial_stop'",
  ).first("cursor");
  expect(cursor).toBe(JSON.stringify(bindings.TOB_FORK_SHADOW_START));
  const health = await worker.fetch(
    new Request("https://oogatron.test/v1/health"),
    bindings,
  );
  expect(await health.text()).not.toContain("fork_trial_stop");
});

it.each(["quota", "time"])(
  "stops shadow work under %s pressure without stopping OBL",
  async (limit) => {
    const t = Date.now();
    vi.setSystemTime(t);
    const bindings = {
      ...enabled(),
      TOB_FORK_ACTIVITY: "0",
      TOB_FORK_SHADOW_START: ago(35),
    };
    await env.DB.prepare("INSERT INTO repos VALUES ('entropylab','rock',1,?,?)")
      .bind(ago(2), ago(2))
      .run();
    await runSync(bindings, "cron");
    vi.setSystemTime(t + 60000);
    if (limit === "quota") remaining = 700;
    else walkEndsAt = t + 111000;
    await runSync(bindings, "cron");
    remaining = 4500;
    vi.setSystemTime(t + 120000);
    queries = [];
    await runSync(bindings, "cron");
    expect(queries).toContain("OblForks");
    expect(queries).not.toContain("list:entropylab");
    const row = await env.DB.prepare(
      "SELECT cursor FROM sync_state WHERE source='fork_trial_stop'",
    ).first("cursor");
    expect(row).toBe(JSON.stringify(bindings.TOB_FORK_SHADOW_START));
  },
);

it("prunes expired trial rows on daily maintenance with scanning off", async () => {
  const old = ago(31 * 24 * 60);
  await env.DB.prepare(
    "INSERT INTO project_forks (repo,github_id,checked_at) VALUES ('entropylab',1001,?),('bedrock',1001,?)",
  )
    .bind(old, ago(2))
    .run();
  await env.DB.prepare(
    "INSERT INTO sync_state VALUES ('*','fork_rotation','[]',?)",
  )
    .bind(old)
    .run();
  await env.DB.prepare(
    "DELETE FROM sync_state WHERE source='rollups_checked'",
  ).run();
  await runSync(enabled(), "cron");
  expect(
    (await env.DB.prepare("SELECT repo FROM project_forks").all()).results,
  ).toEqual([{ repo: "bedrock" }]);
});

it("continuously monitors active projects without a trial or public fork data beyond OBL", async () => {
  const start = Date.now();
  vi.setSystemTime(start);
  const monitor = { ...enabled(), TOB_FORK_ACTIVITY: "monitor" };
  const { monitorProjects, publishProjects, trialWindow } =
    await import("../src/sync/fork-trial");
  expect(monitorProjects(monitor)).toBe(true);
  expect(publishProjects(monitor)).toBe(false);
  expect(monitorProjects({ ...monitor, TOB_FORK_SHADOW_START: ago(31) })).toBe(
    false,
  );
  expect(monitorProjects({ ...monitor, OBL_FORK_ACTIVITY: "0" })).toBe(false);
  expect(monitorProjects({ ...monitor, TOB_FORK_ACTIVITY: "other" })).toBe(
    false,
  );
  for (const name of ["bedrock", "entropylab"])
    await env.DB.prepare("INSERT INTO repos VALUES (?,'rock',1,?,?)")
      .bind(name, ago(2), ago(2))
      .run();
  const tick = async (minute: number) => {
    vi.setSystemTime(start + minute * 60000);
    queries = [];
    expect(trialWindow(monitor, Date.now())).toBeUndefined();
    const result = await runSync(monitor, "cron");
    expect(result.budgetSpent).toBeLessThanOrEqual(40);
    expect(queries).toContain("OblForks");
    return queries;
  };
  const own = commit("7".repeat(40), ago(100));
  histories[own.oid] = [own];
  events = [push(own.oid, pushedAt)];
  await tick(0);
  const original = await stats();
  const generation = await env.CACHE.get("cache:gen");
  const work = commit("8".repeat(40), ago(90));
  histories[work.oid] = [work];
  events = [push(work.oid, projectAt)];
  expect(await tick(1)).toContain("list:bedrock");
  expect(await tick(2)).toContain("activity");
  expect(await tick(3)).toContain("list:entropylab");
  expect(await tick(4)).toContain("activity");
  const privateTimes = await env.DB.prepare(
    "SELECT repo, last_push_at FROM project_forks ORDER BY repo",
  ).all();
  expect(privateTimes.results).toEqual(
    ["bedrock", "entropylab"].map((repo) => ({
      repo,
      last_push_at: projectAt,
    })),
  );
  expect(await env.CACHE.get("cache:gen")).toBe(generation);
  expect(await stats(monitor)).toEqual(original);
  await env.CACHE.put("cache:gen", "cold");
  expect(await stats(monitor)).toEqual(original);
  // Keep the discovery cache current while jumping beyond the trial duration.
  vi.setSystemTime(start + 181 * 60000);
  await env.DB.prepare("UPDATE repos SET last_checked_at=?").bind(ago(0)).run();
  expect(await tick(181)).toContain("list:bedrock");
  const health = await worker.fetch(
    new Request("https://oogatron.test/v1/health"),
    monitor,
  );
  const body = await health.json<any>();
  expect(
    Object.keys(body.sync_state).some(
      (k) => k.startsWith("*/fork") || k === "bedrock/forks",
    ),
  ).toBe(false);
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM sync_runs WHERE json_type(detail,'$.forkTrial') IS NOT NULL",
    ).first("n"),
  ).toBe(0);
});
