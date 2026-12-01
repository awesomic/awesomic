/**
 * The local-development sign-in shortcuts: the `GET /dev/login-as/:identifier` route and the reset
 * link returned in the `POST /auth/password-reset/request` response.
 *
 * Both hand out account access without the mailbox, so they need an explicit opt-in that only a
 * local checkout writes (`scripts/setup-worktree.sh` sets it in `worker-engine/.env`). A missing
 * `NODE_ENV` is not that opt-in: a self-hosted or misconfigured deploy that forgets it must stay
 * closed. `NODE_ENV=production` refuses the shortcuts even when the flag is set.
 */
export const LOCAL_DEV_AUTH_SHORTCUTS_ENV = "LOCAL_DEV_AUTH_SHORTCUTS";

export function isLocalDevAuthShortcutsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] === "true" && env.NODE_ENV !== "production";
}
