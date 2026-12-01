/**
 * Where Marketplace sign-in sends a customer whose Marketplace company was connected to the Studio
 * account they already had. That connection proves nothing about who holds the account, so the
 * Marketplace button never opens it; the page says which sign-in does. Mirrors
 * `CONNECTED_ACCOUNT_SIGN_IN_PATH` in `worker-engine/src/auth/oauth/oauth-core.ts`.
 */
export const CONNECTED_ACCOUNT_PATH = "/connected-account";

/** The sign-in page opened on "Reset your password", for an owner who has no password or forgot it. */
export const SET_PASSWORD_PATH = "/login?mode=forgot";
