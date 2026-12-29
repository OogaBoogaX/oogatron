// A nonempty shadow start always vetoes publication, even after expiry or
// on a configuration error. Switching from measurement to publication needs
// a deliberate change of both settings.
export function publishProjects(env: Env) {
  return (
    env.OBL_FORK_ACTIVITY === "1" &&
    env.TOB_FORK_ACTIVITY === "1" &&
    env.TOB_FORK_SHADOW_START === ""
  );
}

// Continuous monitoring uses the normal rotation without trial timing,
// measurement writes or a public response. Unknown settings stay off.
export function monitorProjects(env: Env) {
  return (
    publishProjects(env) ||
    (env.OBL_FORK_ACTIVITY === "1" &&
      env.TOB_FORK_ACTIVITY === "monitor" &&
      env.TOB_FORK_SHADOW_START === "")
  );
}

const BLOCK = 30 * 60_000;

// Assign runs before seeing the workload. Each minute of the hour gets
// one control and one shadow observation across these four half hours.
export function trialWindow(env: Env, now: number) {
  const value = env.TOB_FORK_SHADOW_START;
  if (!value || env.OBL_FORK_ACTIVITY !== "1" || env.TOB_FORK_ACTIVITY !== "0")
    return;
  const start = Date.parse(value);
  if (!Number.isFinite(start) || new Date(start).toISOString() !== value)
    return;
  const block = Math.floor((now - start) / BLOCK);
  if (block < 0 || block >= 4) return;
  return {
    block,
    shadow: block === 1 || block === 2,
    until: start + (block + 1) * BLOCK,
  };
}

// Only aggregate measurements live in the existing, one-day sync run.
// Never put project names, IDs, raw activity, messages or logins here.
export function trialReading(
  window: NonNullable<ReturnType<typeof trialWindow>>,
) {
  return {
    block: window.block,
    shadow: window.shadow,
    obl: "skipped",
    oblPending: 0,
    oblMs: 0,
    oblPushAgeMs: null as number | null,
    quota: null as number | null,
    task: "none",
    projectMs: 0,
    projectRequests: 0,
    github: 0,
    rowsRead: 0,
    rowsWritten: 0,
    withinHour: false,
    failed: false,
  };
}

export type TrialReading = ReturnType<typeof trialReading>;

export function measureRows(
  trial: TrialReading | undefined,
  result: D1Result<unknown>,
) {
  if (trial) {
    trial.rowsRead += result.meta.rows_read;
    trial.rowsWritten += result.meta.rows_written;
  }
}
