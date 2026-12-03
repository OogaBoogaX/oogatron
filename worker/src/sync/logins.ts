import { GITHUB_TIMEOUT_MS } from "../config";
import type { SyncContext } from "./context";

// A rename otherwise reaches a row only with that person's next event, so
// someone renamed and then quiet kept a login GitHub no longer knows. Each run
// asks GitHub about one known account by its permanent id, each in its turn.
// Returns whether the row changed. Costs 1 subrequest, or 2 for a rename.
export async function refreshOneLogin(
  ctx: SyncContext,
  turn: number,
): Promise<boolean> {
  const accounts = ctx.resolver.accounts();
  if (accounts.length === 0) return false;
  const { githubId, login } = accounts[turn % accounts.length];
  ctx.budget.spend();
  const res = await fetch(`https://api.github.com/user/${githubId}`, {
    headers: {
      authorization: `bearer ${ctx.env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": "oogatron",
    },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    // A deleted account keeps the name its history was made under.
    if (res.status === 404) return false;
    throw new Error(`GitHub user HTTP ${res.status}`);
  }
  const user = (await res.json()) as {
    id: number;
    login: string;
    type: string;
  };
  // Bots are stored under one canonical spelling the REST API does not use.
  if (user.id !== githubId || user.type !== "User" || user.login === login)
    return false;
  ctx.budget.spend();
  // The identity triggers refuse a login that another row already holds.
  const updated = await ctx.db
    .prepare("UPDATE contributors SET login = ?1 WHERE github_id = ?2")
    .bind(user.login, githubId)
    .run();
  return (updated.meta.changes ?? 0) > 0;
}
