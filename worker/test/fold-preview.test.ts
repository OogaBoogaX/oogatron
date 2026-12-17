import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { EXCLUDED_REPOS } from "../src/config";
import { recomputeRollups } from "../src/db/rollups";
import { Budget } from "../src/sync/budget";
import type { SyncContext } from "../src/sync/context";
import { activeRepos } from "../src/sync/repos";

describe("entropylab-preview folded into entropylab", () => {
  it("moves its history and counts, once each, and tracks it no more", async () => {
    // Setup applied every migration to an empty DB: drop this one's guard to
    // stand where production did, then run the real SQL over history.
    await env.DB.prepare("DROP TRIGGER reject_preview_events").run();
    const event = (repo: string, sha: string, contributor: number) =>
      env.DB.prepare(
        `INSERT INTO activity_events
           (repo, contributor_id, type, external_id, occurred_at, payload, landed)
         VALUES (?, ?, 'commit', ?, '2026-11-03T02:13:54Z', ?, 1)`,
      ).bind(
        repo,
        contributor,
        sha,
        JSON.stringify({ headline: sha, authoredAt: "2026-11-03T02:13:54Z" }),
      );
    const state = (repo: string) =>
      env.DB.prepare(
        "INSERT INTO sync_state (repo, source, cursor, updated_at) VALUES (?, 'commits', '\"x\"', '2026-11-03T00:00:00Z')",
      ).bind(repo);
    const repo = (name: string) =>
      env.DB.prepare(
        "INSERT INTO repos (name, default_branch, is_active, discovered_at, last_checked_at) VALUES (?, 'main', 1, '2026-11-01T00:00:00Z', '2026-11-03T00:00:00Z')",
      ).bind(name);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO contributors (id, login, is_bot, last_seen_at) VALUES (1, 'maker', 0, '2026-11-03T02:13:54Z'), (2, 'deploy[bot]', 1, '2026-11-03T02:13:54Z')",
      ),
      repo("entropylab"),
      repo("entropylab-preview"),
      state("entropylab"),
      state("entropylab-preview"),
      event("entropylab", "own", 1),
      event("entropylab", "both", 1),
      event("entropylab-preview", "both", 1),
      event("entropylab-preview", "setup", 1),
      event("entropylab-preview", "build", 2),
    ]);

    const migration = env.TEST_MIGRATIONS.find((m) =>
      m.name.startsWith("0014_"),
    );
    await env.DB.batch(migration!.queries.map((q) => env.DB.prepare(q)));

    const rollups = () =>
      env.DB.prepare(
        "SELECT repo, contributor_id, count, tally FROM daily_rollups ORDER BY contributor_id",
      ).all();
    const moved = (await rollups()).results;
    expect(moved).toEqual([
      { repo: "entropylab", contributor_id: 1, count: 3, tally: 3 },
      { repo: "entropylab", contributor_id: 2, count: 1, tally: 1 },
    ]);
    // The triggers left exactly what a full recount gives.
    await recomputeRollups(env.DB);
    expect((await rollups()).results).toEqual(moved);

    const stats = (await (
      await SELF.fetch("https://oogatron.test/v2/stats?fold=1")
    ).json()) as any;
    expect(stats.repos.map((r: any) => r.name)).toEqual(["entropylab"]);
    expect(stats.repos[0].totals.commits).toBe(3);

    const left = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM sync_state WHERE repo = 'entropylab-preview') AS cursors, (SELECT COUNT(*) FROM sync_state WHERE repo = 'entropylab') AS kept, (SELECT is_active FROM repos WHERE name = 'entropylab-preview') AS active",
    ).first();
    expect(left).toEqual({ cursors: 0, kept: 1, active: 0 });
    expect(EXCLUDED_REPOS).toContain("entropylab-preview");
    await expect(event("entropylab-preview", "late", 2).run()).rejects.toThrow(
      "untracked repository",
    );

    // The Worker before this one could list it as active again, just checked.
    await env.DB.prepare("UPDATE repos SET is_active = 1, last_checked_at = ?")
      .bind(new Date().toISOString())
      .run();
    const ctx = {
      env,
      db: env.DB,
      budget: new Budget(),
    } as unknown as SyncContext;
    expect((await activeRepos(ctx)).map((r) => r.name)).toEqual(["entropylab"]);
  });
});
