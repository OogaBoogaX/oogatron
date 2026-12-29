import { STALE_RUN_MINUTES, SYNC_RUNS_RETENTION_DAYS } from "../config";
import { loadSyncState, stateKey, syncStateUpsert } from "../db/queries";
import { reconcileRollups, recomputeRollups } from "../db/rollups";
import { bumpCacheGeneration } from "../api/cache";
import { Budget } from "./budget";
import { reconcileBots } from "./bots";
import { activeRepos } from "./repos";
import { syncCommits, type CommitsState } from "./commits";
import { syncPrs, type PrsState } from "./prs";
import {
  syncCommitComments,
  syncIssueComments,
  type CommitCommentsState,
  type IssuesState,
} from "./comments";
import { ContributorResolver } from "./identity";
import { RateLimited } from "./github";
import { pruneProjectForks, syncForks } from "./forks";
import { publishProjects, trialWindow, trialReading } from "./fork-trial";
import { refreshOneLogin } from "./logins";
import type { RepoRef } from "./types";
import type { SyncContext } from "./context";

export interface SyncResult {
  skipped: boolean;
  done: boolean;
  kind: "backfill" | "incremental";
  eventsWritten: number;
  budgetSpent: number;
}

// The fairness pointer lives in sync_state under a repo name no real repo can
// have; it records which repo led the last run's rotation.
const ROTATION_REPO = "*";
const ROTATION_SOURCE = "rotation";
// The UTC day the full rollup rebuild last confirmed the incremental one.
const CHECKED_SOURCE = "rollups_checked";

function isBackfilling(state: Map<string, unknown>, repos: RepoRef[]): boolean {
  return repos.some((repo) =>
    ["commits", "prs", "issue_comments"].some((s) => {
      const v = state.get(stateKey(repo.name, s)) as
        { phase?: string } | null | undefined;
      return !v || v.phase === "backfill";
    }),
  );
}

// Round-robin: start after the repo that led last time, so one repo mid-
// backfill eating the whole budget delays the others by at most one cron
// tick, never forever.
function rotated(repos: RepoRef[], lastLead: string | null): RepoRef[] {
  const i = lastLead ? repos.findIndex((r) => r.name === lastLead) : -1;
  if (i < 0) return repos;
  return [...repos.slice(i + 1), ...repos.slice(0, i + 1)];
}

export async function runSync(
  env: Env,
  trigger: "cron" | "admin",
): Promise<SyncResult> {
  const db = env.DB;
  const now = new Date().toISOString();
  const staleBefore = new Date(
    Date.now() - STALE_RUN_MINUTES * 60000,
  ).toISOString();

  // Stale-run guard: a row stuck 'running' past the window is presumed
  // crashed; a fresh one means another invocation is active — skip, so cron
  // and admin-driven runs never overlap.
  await db
    .prepare(
      `UPDATE sync_runs SET status = 'error', finished_at = ?,
         detail = COALESCE(detail, '') || ' [marked stale]'
       WHERE status = 'running' AND started_at < ?`,
    )
    .bind(now, staleBefore)
    .run();
  // Claim and record the attempt in one statement, before any initialization
  // can fail. Separate checking and inserting lets simultaneous triggers race.
  const run = await db
    .prepare(
      `INSERT INTO sync_runs (kind, started_at, status, detail)
       SELECT 'incremental', ?, 'running', ?
       WHERE NOT EXISTS (SELECT 1 FROM sync_runs WHERE status = 'running')
       RETURNING id`,
    )
    .bind(now, JSON.stringify({ trigger, phase: "initializing" }))
    .first<{ id: number }>();
  if (!run) {
    return {
      skipped: true,
      done: false,
      kind: "incremental",
      eventsWritten: 0,
      budgetSpent: 0,
    };
  }

  const runId = run.id;
  // Always leave at least 34 of the 40 subrequests for the normal rotation.
  const forks = trigger === "cron" && env.OBL_FORK_ACTIVITY === "1";
  const budget = new Budget(forks ? 34 : 40);
  const window = forks ? trialWindow(env, Date.parse(now)) : undefined;
  let trial = window && trialReading(window);
  // Latch a failed trial off for this start time, across isolates and cron
  // runs. Piggyback on the normal final write, including early failures.
  const finish = async (statement: D1PreparedStatement, failed = false) => {
    if (
      trial &&
      (failed ||
        trial.failed ||
        trial.obl === "skipped" ||
        !Number.isFinite(trial.quota) ||
        (trial.quota ?? 0) <= 1000 ||
        Date.now() - Date.parse(now) >= 50000)
    ) {
      await db.batch([
        statement,
        syncStateUpsert(db, "*", "fork_trial_stop", env.TOB_FORK_SHADOW_START),
      ]);
    } else {
      await statement.run();
    }
  };
  let ctx: SyncContext | undefined;
  let kind: SyncResult["kind"] = "incremental";
  let phase = "initializing";
  let done = false;
  try {
    // 0009 can run before an old Worker invocation finishes. It may restore a
    // canonical cursor or have committed pages before an alias guard aborts
    // its next page. Finalize only after that run is gone; keep the marker
    // through every failure so cursor reset, rollups and cache can retry.
    const cleanup = await db
      .prepare(
        "SELECT 1 FROM sync_state WHERE repo = '*' AND source = 'foundry_cleanup'",
      )
      .first();
    if (cleanup) {
      await db
        .prepare(
          `DELETE FROM sync_state WHERE repo = 'lightningfoundry'
         OR (repo = '*' AND source = 'rotation'
           AND lower(json_extract(cursor, '$')) IN (
             'lightningfactory', 'lightning-factory', 'lightning_factory',
             'lightningfoundry', 'lightning-foundry', 'lightning_foundry'))`,
        )
        .run();
      await recomputeRollups(db);
      await bumpCacheGeneration(env);
      await db
        .prepare(
          "DELETE FROM sync_state WHERE repo = '*' AND source = 'foundry_cleanup'",
        )
        .run();
    }

    // Finish the event-attribution repair after any old invocation has exited.
    // Keep the marker until both rollups and the public cache reflect the repair.
    const attributionCleanup = await db
      .prepare(
        "SELECT 1 FROM sync_state WHERE repo = '*' AND source = 'attribution_cleanup'",
      )
      .first();
    if (attributionCleanup) {
      await recomputeRollups(db);
      await bumpCacheGeneration(env);
      await db
        .prepare(
          "DELETE FROM sync_state WHERE repo = '*' AND source = 'attribution_cleanup'",
        )
        .run();
    }

    // 0013 asks for every default branch to be walked again, so each stored
    // commit learns whether it landed. An old invocation could write its
    // commits cursor back after the migration, so the cursors are cleared
    // here, after it is gone, with the marker in the same batch.
    const rewalk = await db
      .prepare(
        "SELECT 1 FROM sync_state WHERE repo = '*' AND source = 'landed_rewalk'",
      )
      .first();
    if (rewalk) {
      await db.batch([
        db.prepare("DELETE FROM sync_state WHERE source = 'commits'"),
        db.prepare(
          "DELETE FROM sync_state WHERE repo = '*' AND source = 'landed_rewalk'",
        ),
      ]);
    }

    ctx = {
      env,
      db,
      budget,
      resolver: await ContributorResolver.load(db),
      eventsWritten: 0,
    };

    // Before the walks, which leave no budget on a busy run. A failure here is
    // its own: the run goes on.
    try {
      const turn = Math.floor(Date.parse(now) / 60000);
      if (await refreshOneLogin(ctx, turn)) {
        ctx.contributorsChanged = 1;
        // The walks find contributors by login, so they need the new one.
        ctx.resolver = await ContributorResolver.load(db);
      }
    } catch (refresh) {
      console.error(
        JSON.stringify({
          event: "login_refresh_failed",
          runId,
          message: refresh instanceof Error ? refresh.message : String(refresh),
        }),
      );
    }

    const repos = await activeRepos(ctx);
    const state = await loadSyncState(db);
    if (
      trial &&
      state.get(stateKey("*", "fork_trial_stop")) === env.TOB_FORK_SHADOW_START
    )
      trial = undefined;
    kind = isBackfilling(state, repos) ? "backfill" : "incremental";
    phase = "syncing";
    await db
      .prepare("UPDATE sync_runs SET kind = ?, detail = ? WHERE id = ?")
      .bind(kind, JSON.stringify({ trigger, phase }), runId)
      .run();

    const lastLead = (state.get(stateKey(ROTATION_REPO, ROTATION_SOURCE)) ??
      null) as string | null;
    const order = rotated(repos, lastLead);
    if (order.length > 0 && order[0].name !== lastLead) {
      await syncStateUpsert(
        db,
        ROTATION_REPO,
        ROTATION_SOURCE,
        order[0].name,
      ).run();
    }

    done = true;
    for (const repo of order) {
      const commitsDone = await syncCommits(
        ctx,
        repo,
        state.get(stateKey(repo.name, "commits")) as CommitsState | null,
      );
      const prsDone =
        commitsDone &&
        (await syncPrs(
          ctx,
          repo,
          state.get(stateKey(repo.name, "prs")) as PrsState | null,
        ));
      const issuesDone =
        prsDone &&
        (await syncIssueComments(
          ctx,
          repo,
          state.get(
            stateKey(repo.name, "issue_comments"),
          ) as IssuesState | null,
        ));
      const repoDone =
        issuesDone &&
        (await syncCommitComments(
          ctx,
          repo,
          state.get(
            stateKey(repo.name, "commit_comments"),
          ) as CommitCommentsState | null,
        ));
      if (!repoDone) {
        done = false;
        break;
      }
    }

    if (
      forks &&
      budget.rateRemaining > 500 &&
      repos.some((r) => r.name === "oogaboogaland")
    ) {
      const extra = new Budget(6);
      try {
        // No extra work in front of fresh upstream activity or an OBL cache bump.
        const projects =
          (publishProjects(env) ||
            (trial?.shadow && budget.rateRemaining > 1000)) &&
          !ctx.eventsWritten &&
          !ctx.contributorsChanged
            ? repos
                .map((r) => r.name)
                .filter((name) => name !== "oogaboogaland")
            : [];
        if (
          await syncForks(
            env,
            extra,
            state,
            projects,
            Math.min(Date.parse(now) + 50000, window?.until ?? Infinity),
            trial,
          )
        )
          ctx.contributorsChanged = 1;
      } catch {
        if (trial) trial.failed = true;
        // An optional reading must never interrupt the org rollups or log
        // GitHub response bodies. Retry from the last complete page.
        console.warn(JSON.stringify({ event: "fork_sync_failed", runId }));
      }
      if (trial)
        trial.quota = Math.min(
          budget.rateRemaining,
          trial.quota ?? extra.rateRemaining,
        );
      budget.spend(extra.spent);
    }

    if (ctx.eventsWritten > 0) {
      await reconcileRollups(db);
      await reconcileBots(db);
      await bumpCacheGeneration(env);
    } else if (ctx.contributorsChanged) {
      // A renamed or newly seen contributor is in the served stats too.
      await bumpCacheGeneration(env);
    }

    // Once a UTC day, rebuild from all history (a few hundred thousand rows
    // read) to prove the incremental rollups kept up. It writes only what
    // differs; anything it had to fix is logged and served at once.
    const today = now.slice(0, 10);
    // A failure here is the check's alone: the run's own work is done, and the
    // next run tries again.
    if (state.get(stateKey(ROTATION_REPO, CHECKED_SOURCE)) !== today) {
      try {
        const drift = await recomputeRollups(db);
        if (drift > 0) {
          console.warn(
            JSON.stringify({ event: "rollups_drift", runId, changes: drift }),
          );
          await bumpCacheGeneration(env);
        }
        const checked = syncStateUpsert(
          db,
          ROTATION_REPO,
          CHECKED_SOURCE,
          today,
        );
        // A short trial leaves private scan rows behind. Keep their original
        // retention limit even with both project switches off.
        if (state.has(stateKey("*", "fork_rotation")))
          await db.batch([checked, pruneProjectForks(db, Date.parse(now))]);
        else await checked.run();
      } catch (check) {
        console.error(
          JSON.stringify({
            event: "rollups_check_failed",
            runId,
            message: check instanceof Error ? check.message : String(check),
          }),
        );
      }
    }

    await finish(
      db
        .prepare(
          "UPDATE sync_runs SET status = 'ok', finished_at = ?, detail = ? WHERE id = ?",
        )
        .bind(
          new Date().toISOString(),
          JSON.stringify({
            trigger,
            partial: !done,
            repos: repos.length,
            eventsWritten: ctx.eventsWritten,
            budgetSpent: ctx.budget.spent,
            forkTrial: trial,
          }),
          runId,
        ),
    );

    // The per-minute cron adds 1,440 rows a day; health reads only the newest.
    // The started_at range is served by idx_sync_runs_started.
    await db
      .prepare(
        "DELETE FROM sync_runs WHERE started_at < ? AND status != 'running'",
      )
      .bind(
        new Date(
          Date.now() - SYNC_RUNS_RETENTION_DAYS * 86400000,
        ).toISOString(),
      )
      .run();
  } catch (e) {
    const message = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    // Rate limiting is an expected, graceful stop: cursors for completed
    // pages are already persisted, the next run resumes.
    const status = e instanceof RateLimited ? "ok" : "error";
    // Pages committed before the stop are in D1 however the run ended, their
    // buckets already moved by the triggers. The next run's overlap re-reads
    // them with nothing new to write, so it would neither settle their dedupe
    // flags nor move the cache generation, and a cached
    // /v2/stats body would hide them for its whole TTL while stamping each
    // hit as current. Finish them here; a failure is logged, never in the way
    // of recording the stop.
    if (ctx && (ctx.eventsWritten > 0 || ctx.contributorsChanged)) {
      try {
        if (ctx.eventsWritten > 0) {
          await reconcileRollups(db);
          await reconcileBots(db);
        }
      } catch (rebuild) {
        console.error(
          JSON.stringify({
            event: "rollups_after_stop_failed",
            runId,
            message:
              rebuild instanceof Error ? rebuild.message : String(rebuild),
          }),
        );
      }
      try {
        await bumpCacheGeneration(env);
      } catch (bump) {
        console.error(
          JSON.stringify({
            event: "cache_bump_after_stop_failed",
            runId,
            message: bump instanceof Error ? bump.message : String(bump),
          }),
        );
      }
    }
    await finish(
      db
        .prepare(
          "UPDATE sync_runs SET status = ?, finished_at = ?, detail = ? WHERE id = ?",
        )
        .bind(
          status,
          new Date().toISOString(),
          JSON.stringify({
            trigger,
            phase,
            partial: true,
            error: message,
            eventsWritten: ctx?.eventsWritten ?? 0,
            budgetSpent: budget.spent,
            forkTrial: trial,
          }),
          runId,
        ),
      true,
    );
    if (status === "error") {
      console.error(
        JSON.stringify({ event: "sync_failed", runId, trigger, message }),
      );
      throw e;
    }
  }

  return {
    skipped: false,
    done,
    kind,
    eventsWritten: ctx?.eventsWritten ?? 0,
    budgetSpent: budget.spent,
  };
}
