# Oogatron

A jumbotron for the voxel world. Oogatron collects contributor analytics from
[OogaBoogaX/entropylab](https://github.com/OogaBoogaX/entropylab), stores them
event-by-event in Cloudflare D1, serves them from a Cloudflare Worker, and
renders them on a voxel jumbotron screen built to sit inside
[OogaBoogaX/oogaboogaland](https://github.com/OogaBoogaX/oogaboogaland) — the
dependency-free WebGL2 floating-island world whose voxel cavemen already
represent entropylab contributors.

See [CLAUDE.md](CLAUDE.md) for the full project spec (the source of truth for
scope, schema, and conventions).

## Architecture

```mermaid
flowchart LR
    subgraph github["GitHub"]
        EL["OogaBoogaX/entropylab<br/>(public repo, branch: rock)"]
        GA["GitHub Actions<br/>CI + deploy on push to rock"]
        OBL["OogaBoogaX/oogaboogaland<br/>(style source + integration target)"]
    end

    subgraph cloudflare["Cloudflare"]
        CRON["Cron trigger<br/>every minute"]
        W["Worker<br/>sync engine + /v1 API"]
        D1[("D1<br/>event-level store + rollups")]
        KV[("KV<br/>15 min response cache")]
        CRON --> W
        W <--> D1
        W <--> KV
    end

    EL -- "GraphQL API<br/>(commits, PRs, reviews, comments)" --> W
    GA -- "wrangler deploy<br/>+ D1 migrations" --> W

    W -- "GET /v1/stats" --> SNAP["scripts/snapshot.mjs"]
    SNAP --> FIX["harness/fixtures/stats.json<br/>(baked snapshot)"]
    FIX --> J["jumbotron/<br/>plain-JS voxel display module"]
    J --> H["harness/<br/>standalone dev page"]

    OBL -. "palette, voxel shading ratios,<br/>LifeHash spectrum (extracted)" .-> J
    FIX -. "Phase 5: inlined at build time,<br/>zero runtime network" .-> OBL
```

Three pieces, deliberately decoupled:

| Piece | What it is | Stack |
| --- | --- | --- |
| `worker/` | Data service: polls the OogaBoogaX org's repos over the GitHub GraphQL API on a per-minute cron, stores every commit / PR / review / comment as an individual event in D1, recomputes daily rollups, and serves a frozen, versioned JSON contract at `/v1/*` with KV caching | TypeScript on Cloudflare Workers + D1 + KV |
| `jumbotron/` | The display: parses the stats JSON, renders LED-board views (totals, per-type leaderboards, per-contributor cards with identicons and sparklines, a scrolling ticker) onto an offscreen canvas, and shows it on a flat-shaded voxel screen mesh | Plain JavaScript, zero dependencies, no build step |
| `harness/` | Standalone dev page: orbit camera, view controls, live-or-fixture data switching, and a Canvas-2D fallback (`?canvas2d=1`) | One static HTML file |

Design principles, from the spec:

- **Cron polling only** — no webhooks (they would need admin on entropylab).
  Ingestion is budget-metered and resumable, so a full history backfill
  completes across multiple Worker invocations.
- **Event-level storage** — not counters — so any later filtering by
  contributor, type, or time window needs no schema change.
- **Snapshot-first integration** — the jumbotron module never fetches.
  Data is always pushed in via `update(statsJson)`; oogaboogaland will bake
  the snapshot in at build time and stay zero-network at runtime.
- **Bots are stored but excluded by default** (`?include_bots=1` overrides),
  and unmatched commit emails become salted-hash identities — raw emails are
  never stored.

## How activity is counted

Events are stored raw and complete. Two things are decided from them, as
events change, and stored so no read path re-derives a rule per request:

- **Activity** (`activity_events.counted`): every distinct event. The recent
  feed, each contributor's last activity per repo, and who counts as a
  contributor at all read this. A push to a PR branch, a comment or a merge
  is activity the moment it happens.
- **Contributions** (`daily_rollups.tally`): what the counts and leaderboards
  serve. Every activity event is one, except that a commit counts only once
  it is on the default branch, as on GitHub's contribution graph
  (`activity_events.landed`, `TALLIED` in `worker/src/db/rollups.ts`).

The rules:

- **Commits** come from each repo's default branch **and every PR's branch**,
  whatever the PR's state, so work is activity as soon as it's pushed. Both
  walkers share one commit-to-event mapping (`commitEvent` in
  `worker/src/sync/commits.ts`); a SHA reached both ways is one row. A commit
  is *landed* when the default-branch walk reaches it, or when its PR was
  merged into the default branch with a merge commit (two parents), which
  puts the branch's own SHAs there. A commit on a branch alone is activity, not a
  contribution.
- **Merges:** a merged PR is one `merge` for whoever pressed the button, its
  own count (`merges`), not a commit. The merge commit is its author's
  commit, as it is on GitHub.
- **Patch identity:** a rebase merge, a rebased PR branch or an `--amend`
  leaves the same patch under several SHAs. Commits with the same repo,
  author, author date and headline count once: a copy on the default branch
  before one on a branch alone, then the newest.
- **Squash merges:** the PR's branch commits are their authors' activity; the
  squash commit, which GitHub authors as the PR's author, is the
  contribution.
- **Bots** are stored under one canonical `name[bot]` login (GitHub's GraphQL
  says `dependabot` for a PR author but `dependabot[bot]` for a commit author,
  with the same account id) and excluded from responses by default.

### Personal OBL forks

When enabled, [OBL #1997](https://github.com/OogaBoogaX/oogaboogaland/issues/1997)
adds `obl_fork_activity` to `/v2/stats`. Each row carries just `login` and
`last_seen_at`. The island uses the later of this time and ordinary activity
for clanking and routes the work to OBL. A contributor can work on a fork
without appearing among OBL's upstream contributors. The event store,
onboarding, tally, ticker and leaderboards keep their existing inputs.

The [clanking hour](https://github.com/OogaBoogaX/oogaboogaland/issues/2000)
starts when GitHub first receives new work pushed by its author. Local commit
dates and poll times do not set it. This includes the first push to a new
branch. Syncs, tags, deletions and repeat commits do not earn another hour.

After the normal cron walks, Oogatron checks a page of direct public OBL
forks. The cutoff for both the fork list and its activity is the start of
that check, so a push during the earlier walks can qualify in the same run.
A changed fork's `pushedAt` schedules a read of its latest 100
[repository activities](https://docs.github.com/en/rest/repos/repos#list-repository-activities)
by repository ID. For branch updates the Worker compares up to ten owner
commits on either side of each update. It checks the pusher and author IDs,
skips merges and upstream commits, and processes updates in time order.
One fork gets a turn per minute within the six reserved subrequests.
Recent changes get one second look after a minute to allow for GitHub's activity list
catching up. A failed read leaves the previous time available for retry.

Migration `0016_obl_fork_pushes.sql` keeps the old reading until a newer
push qualifies. The private scan row holds the repository ID, times and
up to 1,000 account-specific commit fingerprints to recognize copies even
after the original push leaves the activity page. Scans drop markers older
than 30 days and remove rows idle for 30 days. No raw SHAs, branch names,
messages or emails are stored here. The island can keep the public time in
a baked snapshot.

The deploy workflow applies the migration before deploying the Worker
with `OBL_FORK_ACTIVITY = "1"` in `worker/wrangler.toml`. Set it to `"0"`
and redeploy to disable polling and output. The settings have separate cache keys. No backfill
is required. During rollout, check the cron logs for `fork_sync_failed` and
`fork_page_failed` and compare a fork-only push with the ordinary totals.

### Personal forks of other tracked projects

[OBL #2019](https://github.com/OogaBoogaX/oogaboogaland/issues/2019)
adds an optional `repo_fork_activity` array to `/v2/stats`. Each row carries
`repo` (the upstream short name), `login` and `last_seen_at`. OBL keeps its
original field. The same ownership, authorship and contribution rules apply
to every active repository in the ordinary sync.

The deployed configuration uses `OBL_FORK_ACTIVITY = "1"`,
`TOB_FORK_ACTIVITY = "1"` and an empty `TOB_FORK_SHADOW_START`.
It publishes verified push times for clanking across active projects.
Contribution counts, eligibility and repository membership stay unchanged.
Set `TOB_FORK_ACTIVITY` to `"monitor"` and redeploy to keep scanning privately,
or to `"0"` to stop the extra checks. Both settings leave OBL enabled.
Existing snapshots can retain earlier timestamps until refreshed.

The minute cron still reserves 34 of its 40 requests for normal work. OBL
gets the first call on the other six, including follow-ups and retries.
On a quiet pass with time and GitHub quota to spare, up to three remaining
requests can list another project's forks or verify one queued fork.
A project with no recent forks waits 15 minutes between listings. One
with recent but unchanged forks waits five. Sustained OBL activity can
defer other projects indefinitely. Verified project times appear on the
next ordinary stats rebuild, which can take another 15 minutes.
The clanking hour still starts at the actual push.

Migration `0017_project_forks.sql` keeps a private scan row per project and
known owner. A queued check holds the upstream, fork and owner IDs, archive
flag and push time. Only one page of up to 100 forks is queued at a time.
Scans use the same 1,000-fingerprint limit per row and 30-day window as OBL.
Project passes and daily maintenance prune idle rows, including after a
trial. Public health omits project cursors, rotation, trial controls and
measurements. OBL's existing cursor stays visible.

### Optional timed comparison

Apply migration 0017 before deploying the Worker. For a separate, timed
comparison switch to `TOB_FORK_ACTIVITY = "0"`
and leave `OBL_FORK_ACTIVITY = "1"`. An empty `TOB_FORK_SHADOW_START`
then gives the OBL-only baseline.

For an authorized private trial set `TOB_FORK_SHADOW_START` to a single
UTC instant in `YYYY-MM-DDTHH:mm:ss.sssZ` format. Keep the public flag
off. The existing cron runs four half-hour blocks in order, OBL only,
shadow, shadow, OBL only. That gives each minute of an hour a counterpart.
The recording expires after two hours. An invalid, conflicting or expired
start never switches on publication. Clear the start to cancel early.

A sync or fork failure, skipped OBL stage, low GitHub quota (1,000 points
or less) or a run reaching 50 seconds stops further project turns for that
start time. Investigate the cause before scheduling another window. Check
for missed or delayed minutes and stop manually for latency regressions,
ordinary sync backlog or unexpected charges. A partial trial cannot clear
the release conditions.

Read the private `sync_runs.detail` measurements within a day. Group by
block and compare the next minute after a project check as well. For example

```sql
SELECT json_extract(detail,'$.forkTrial.block') AS block, count(*) AS runs,
       sum(json_extract(detail,'$.forkTrial.github')) AS extra_github,
       sum(json_extract(detail,'$.forkTrial.rowsRead')) AS extra_reads,
       sum(json_extract(detail,'$.forkTrial.rowsWritten')) AS extra_writes,
       sum(json_extract(detail,'$.forkTrial.withinHour')) AS timely_checks,
       max(json_extract(detail,'$.forkTrial.oblPushAgeMs')) AS max_obl_age_ms
FROM sync_runs
WHERE json_valid(detail) AND json_type(detail,'$.forkTrial') = 'object'
GROUP BY block ORDER BY block;
```

OBL age measures push to the successful D1 update. Check the first ordinary
feed poll and the visible island separately. A timely project check can
still miss the hour if the cache refresh arrives late. On regular
`/v2/stats` misses a background task can measure the extra serialized bytes
once per shadow block. Only counts appear in the private
`fork_trial_payload` log. The public response and cache stay OBL-only.
Account for sample claims, background reads, bookkeeping, storage, Worker
CPU, KV and logs separately from the scan counters.

Check OBL responsiveness, ordinary sync progress and incremental charges.
If OBL slows down or costs rise, restore OBL-only monitoring by setting
`TOB_FORK_ACTIVITY = "0"`, clearing the start and redeploying.
To publish after a comparison, clear the start, set
`TOB_FORK_ACTIVITY = "1"` and redeploy.

## API

All responses are JSON with CORS enabled for GET and carry
`meta: { generated_at, repo, schema_version }`. Cached responses expire
after 15 minutes. Ordinary sync changes and new OBL push times invalidate
them earlier.

| Endpoint | Returns |
| --- | --- |
| `GET /v1/stats` | Legacy schema 2: totals, leaderboards, and the complete per-contributor breakdown with weekly buckets (commits, PRs, reviews only) |
| `GET /v2/stats` | Schema 3, the snapshot format: everything above plus `issues`/`comments`, per-repo leaderboards and last activity, and `recent` — the newest 12 events per (repo, contributor, type) cell, so the island's client-side filters never run dry |
| `GET /v1/contributors` | Roster with lifetime counts (no weekly detail) |
| `GET /v1/contributors/{login}` | One contributor, with `?from=`, `?to=`, `?type=` filters recomputed from raw events |
| `GET /v1/health` | Last sync run, cursors, and row counts |
| `POST /admin/backfill` | Bearer-token protected; runs one budget-bounded sync slice (loop until `done: true` to drive a full backfill) |

The contract is frozen at `schema_version: 1`; only additive changes are
allowed. `scripts/lib/validate-stats.mjs` is the dependency-free validator
shared by the test suite, the snapshot script, and the jumbotron's data layer,
so the fixture and the live API can never drift apart silently.

## Running locally

The jumbotron and harness are static files — any static server works:

```sh
python3 -m http.server 8765
# then open:
#   http://localhost:8765/harness/                 fixture data (offline)
#   http://localhost:8765/harness/?src=<worker>    live data from a deployed worker
#   http://localhost:8765/harness/?canvas2d=1      Canvas-2D fallback path
```

Worker development and tests (vitest running inside the real Workers runtime,
with recorded GraphQL fixtures — no network):

```sh
cd worker
npm install
npm test           # sync engine, rollups, API, contract tests
npm run typecheck
npm run dev        # local dev server via wrangler
```

Harness smoke test (headless Chrome, fails on any console error in either
render path):

```sh
npm install        # repo root
npm run smoke
```

## Deployment

One-time provisioning in a Cloudflare account (IDs go in
`worker/wrangler.toml`; they are not secrets):

```sh
cd worker
wrangler d1 create oogatron
wrangler kv namespace create CACHE
wrangler d1 migrations apply oogatron --remote
wrangler secret put GITHUB_TOKEN   # fine-grained PAT, public-repo read-only
wrangler secret put ADMIN_TOKEN    # e.g. openssl rand -hex 32
wrangler deploy
```

Then drive the initial backfill until it reports `done: true`:

```sh
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<your-worker>/admin/backfill
```

CI/CD runs entirely in GitHub Actions: `ci.yml` (typecheck, lint, tests,
harness smoke) on every PR and push to `rock`, and `deploy.yml` (D1 migrations
+ `wrangler deploy`) on push to `rock`, using the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` repo secrets. Nothing is org-specific, so the repo can
transfer with only a secrets re-check.

## Operations

### Usage and cost

The per-minute cron makes D1 usage the thing to watch. D1 bills rows read and
written, not bytes stored — the database itself is only a few MB. In steady
state the worker reads roughly 0.8M rows and writes roughly 9k rows per hour
(about 0.6B reads and 6M writes a month), comfortably inside the Workers Paid
plan's included 25B reads and 50M writes.

Keeping it there depends on a few rules the code enforces; keep them when
changing it:

- **Never re-derive dedupe per request.** Filter on `counted` (the `COUNTED`
  constant in `worker/src/db/rollups.ts`). Correlated subqueries in the stats
  path once cost ~570k row reads per cache miss.
- **The recent feed reads a bounded slice, never all history.** Each
  (repo, contributor, type) is read back to its 48th newest counted event on
  `idx_events_counted_recent`, about 3,800 rows in all instead of every counted
  event. A row past its own type's eleventh one-minute window can never be
  kept (see `shortGroups` in `worker/src/db/recent.ts`), so a group whose
  slice stops short of that point is read whole, and the feed is exactly what
  all history gives. It relies on GitHub's `YYYY-MM-DDTHH:MM:SSZ` timestamps
  sorting as text in time order; a group with any other form is read whole.
- **Rollups follow events; never recount them per sync.** Migration 0012's
  triggers move an event's `daily_rollups` bucket as it is inserted, edited,
  (un)counted or deleted, and note in `counted_dirty` every commit identity
  group or oid whose dedupe may have moved; `reconcileRollups` re-evaluates
  only those commits, by index seeks. A sync that writes one event reads tens
  of rows for it instead of the ~230k a rebuild from all history costs. The
  full `recomputeRollups` stays for migrations, cleanups and a once-a-day
  check that logs `rollups_drift` if it ever has to fix anything. Count
  written events from the upsert's `RETURNING`, never `meta.changes`, which
  includes what the triggers write.
- **Every upsert is guarded** so an unchanged row writes nothing. The sync
  re-fetches overlap windows every minute; unguarded writes to events or
  contributors turn that into millions of rewrites a day.
- **Both commit walkers must emit byte-identical payloads**, or the guarded
  upsert flips the row between them every run and forces a rollup
  reconcile and a stats rebuild each tick.

To check usage:

```sh
cd worker
npx wrangler d1 info oogatron                      # 24h rows read/written
npx wrangler d1 insights oogatron --timePeriod 1h --sort-by reads   # or writes
```

### Sync health

`GET /v1/health` shows the last run, each repo/source cursor and its phase
(`backfill` or `incremental`), and row counts. `freshness` reports the latest
attempt, latest successful finish and whether ingestion is healthy. Its age
measures sync time, not the response's `generated_at` or an event's date:
a quiet repository can be freshly checked without having new contributions.
Each cursor's `age_seconds` measures its last persisted check/page. Attempts
are recorded in `sync_runs` before initialization (kept for one day).

- **A killed run** (e.g. the runtime disconnects the cron invocation) never
  marks itself finished, and later runs skip while it looks active. The
  stale-run guard reclaims it after `STALE_RUN_MINUTES` (5) and syncing
  resumes on its own. GitHub requests time out after 20 seconds so a hung
  request can't cause this.
- **A run erroring every minute** (`status: error` with the same message) means
  initialization or a sync page is failing; its phase and error identify where.
  Cursors retain completed pages. Fix the cause and deploy — the next run
  resumes from the stored cursors.
- **No new attempts** can mean missing cron delivery or a failure before D1
  can record the attempt. Check Cloudflare Cron Events and the
  `cron_sync_failed` log, which includes the expression and scheduled time.
  Handler failures propagate to Cloudflare rather than appearing as successful
  invocations. Manage the every-minute `*/1 * * * *` trigger in
  `worker/wrangler.toml`; schedule changes can take up to 15 minutes to propagate.

### Re-walking history

`0009_canonical_lightningfoundry.sql` consolidates the historical
`lightningfactory`, `lightning-foundry`, and separator/case variants into
`lightningfoundry`. Only repeated `external_id` values within that rename
family are removed; distinct events remain, even at the same timestamp.
On a duplicate, the canonical row's payload wins, or the last ingested alias
copy if no canonical row exists. Existing merge/patch counting rules are then
re-applied and the repository's rollups rebuilt immediately. BananaPayServer
remains a separate repository.

The migration consolidates discovery metadata and clears only Foundry's
opaque sync cursors for a canonical re-walk. Discovery and persistence now
normalize the historical names. Database guards reject retired-name writes
from an old worker between migration and deployment: an overlapping old run
can fail with `retired repository alias: use lightningfoundry`, rolling back
its whole page and cursor advance. Its replacement retries canonically; no
event page is skipped. The migration also leaves a one-time
`*/foundry_cleanup` marker: after the old run finishes, the new worker resets
Foundry's cursors again, rebuilds all rollups (including any earlier pages
the old run committed), and invalidates the response cache before removing
the marker. A failure keeps it pending for a safe retry. Check health after
deployment for recurring failures, and confirm the marker is gone before
baking a new snapshot. Cached pre-migration responses can remain for up to
60 seconds before that finalization; a fresh query string bypasses them.

`0013_contribution_tally.sql` needs every default branch walked again, so each
stored commit learns whether it is on the default branch (`landed`). It leaves
a one-time `*/landed_rewalk` marker rather than deleting cursors itself: after
any old run has finished, the new worker clears every `commits` cursor and the
marker in one batch, so an old run cannot write a cursor back and skip a
repository. Commits stored before the migration count as landed until their
repository's walk finishes. Before baking a new snapshot, confirm the marker is
gone and `/v1/health` shows each repository's `commits` back in `incremental`.

A migration that deletes `sync_state` rows (as `0005` and `0008` do) makes
those repos re-read their full history. A run that started before the
migration can write its old cursors back afterward, silently skipping the
re-walk for some repos. Check `/v1/health` afterward; to reset a repo by hand,
guard against an in-flight run:

```sh
npx wrangler d1 execute oogatron --remote --command \
  "DELETE FROM sync_state WHERE source IN ('commits','prs') AND repo = '<repo>'
   AND NOT EXISTS (SELECT 1 FROM sync_runs WHERE status = 'running')"
```

`changes: 0` means a run was in progress — retry a few seconds later (runs
start each minute and take under 30 seconds).

### Deploy notes

- Normal deploys happen by merging to `rock`. A manual `wrangler deploy`
  ships whatever branch is checked out, and the next push to `rock`
  overwrites it — land manual deploys on `rock` promptly.
- Stacked PRs: GitHub does not always retarget a PR to `rock` when its base
  branch merges. Confirm the base before merging, or the change lands on the
  old branch and never deploys.

## oogaboogaland integration

The jumbotron is built to be dropped into oogaboogaland as a prop
(spec "Phase 5", a separate effort against that repo):

- **Zero runtime network.** oogaboogaland's CSP and privacy promise forbid
  runtime requests, so the stats snapshot is inlined at build time by its
  build script; a scheduled workflow there re-bakes it periodically.
  `scripts/snapshot.mjs` produces exactly that artifact.
- **Engine-agnostic mesh.** The module takes a `WebGL2RenderingContext` and a
  view-projection matrix — it owns only its model transform — so it can be
  drawn by oogaboogaland's renderer directly, or re-meshed with the island's
  native `box()`/`BL.models.merge` builders during integration.
- **Interaction hook.** The per-contributor card view exists so that "poke an
  Ooga → the jumbotron shows their stats" becomes a one-call integration:
  `jumbotron.setView("contributor", { login })`.
- **Fallback parity.** The Canvas-2D display core mirrors oogaboogaland's
  `?canvas2d=1` degradation strategy.

To make it read as native, the visual style was extracted from a clone of the
oogaboogaland source rather than invented: the palette tokens in
`jumbotron/views.js` carry the island's actual material colors (wood, plank,
paper, its amber accent, the matrix-green and teal of its in-world lab
screens), the cabinet copies its crate's frame-to-panel proportions, per-face
shading uses the measured day ratios of its lighting model
(top : lit : dark : bottom ≈ 1.0 : 0.75 : 0.5 : 0.33), and contributor
identicons draw their colors from the same LifeHash spectrum its identicon
system uses.

## Sources & credits

- **Data:** the public activity of
  [OogaBoogaX/entropylab](https://github.com/OogaBoogaX/entropylab), ingested
  via the [GitHub GraphQL API](https://docs.github.com/en/graphql) (with the
  REST API used for count verification). Public contributor handles and public
  activity only — no private data of any kind.
- **Visual style:**
  [OogaBoogaX/oogaboogaland](https://github.com/OogaBoogaX/oogaboogaland) —
  palette values, voxel shading ratios, screen/cabinet proportions, and HUD
  language extracted from its source.
- **Identicon colors:** the color spectrum of
  [LifeHash](https://github.com/BlockchainCommons/bc-lifehash) by Blockchain
  Commons (BSD-2-Clause-Patent), which oogaboogaland ports for its in-world
  identicons.
- **Platform:** [Cloudflare Workers, D1, and KV](https://developers.cloudflare.com/workers/);
  deploys via [`cloudflare/wrangler-action`](https://github.com/cloudflare/wrangler-action).
