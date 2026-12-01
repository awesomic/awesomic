import { instanceUiDefaults } from "./instance-ui-defaults";
import { isSameOriginPath } from "./same-origin-path";
import { STORAGE_KEYS } from "./storage-keys";

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Coming back from GitHub. The server's OAuth callback returns the browser to
 * the page that started the connection with `?github=connected` or
 * `?github=failed&reason=<code>`. These helpers read that outcome once and
 * build a clean path to come back to, so a reload never replays it.
 */

/** Query keys and values the worker's GitHub OAuth callback writes. */
const GITHUB_OUTCOME_PARAM = "github";
const GITHUB_REASON_PARAM = "reason";
/** What GitHub appends to the App's Setup URL after the repository picker. */
const GITHUB_INSTALL_PARAMS = ["installation_id", "setup_action"] as const;
const GITHUB_OUTCOME_CONNECTED = "connected";
const GITHUB_OUTCOME_FAILED = "failed";

/** Failure reasons that get their own words; any other code reads as a generic retry. */
const FAILURE_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["access_denied", "GitHub connection was cancelled."],
  [
    "token_expires",
    `${capitalize(instanceUiDefaults.githubAppName)} is misconfigured (its tokens expire). Ask an admin to turn off token expiration.`,
  ],
  ["not_configured", "GitHub sign-in isn't set up on this server yet."],
]);
const GENERIC_FAILURE_MESSAGE = "Could not connect GitHub. Try again.";

type GithubConnectionOutcome = { kind: "connected" } | { kind: "failed"; message: string };

function githubConnectFailureMessage(reason: string | null): string {
  return (reason && FAILURE_MESSAGES.get(reason)) || GENERIC_FAILURE_MESSAGE;
}

export function readGithubConnectionOutcome(params: URLSearchParams): GithubConnectionOutcome | null {
  const outcome = params.get(GITHUB_OUTCOME_PARAM);
  if (outcome === GITHUB_OUTCOME_CONNECTED) return { kind: "connected" };
  if (outcome === GITHUB_OUTCOME_FAILED) {
    return { kind: "failed", message: githubConnectFailureMessage(params.get(GITHUB_REASON_PARAM)) };
  }
  return null;
}

/**
 * The same query without a GitHub outcome. `reason` is a generic name, so it is
 * dropped only when it travels with a `github` outcome.
 */
export function withoutGithubConnectionOutcome(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  if (next.has(GITHUB_OUTCOME_PARAM)) {
    next.delete(GITHUB_OUTCOME_PARAM);
    next.delete(GITHUB_REASON_PARAM);
    for (const key of GITHUB_INSTALL_PARAMS) next.delete(key);
  }
  return next;
}

/** Where GitHub should send the person back: this page, minus any earlier outcome. */
export function buildGithubConnectReturnPath(pathname: string, search: string): string {
  const query = withoutGithubConnectionOutcome(new URLSearchParams(search)).toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** How long the starting page is remembered across GitHub's App install hop. */
const RETURN_STASH_TTL_MS = 30 * 60 * 1000;

type ReturnStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function sessionStore(): ReturnStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Remember the page a connection started on. A first connection that reaches
 * no installation goes on to the App's install page, and GitHub then returns to
 * the App's fixed Setup URL rather than to this page.
 */
export function stashGithubConnectReturnPath(path: string, storage: ReturnStorage | null = sessionStore()): void {
  if (!storage || !isSameOriginPath(path)) return;
  try {
    storage.setItem(
      STORAGE_KEYS.githubConnectReturn,
      JSON.stringify({ path, expiresAt: Date.now() + RETURN_STASH_TTL_MS }),
    );
  } catch {
    /* storage unavailable: GitHub's own return page is where the person lands */
  }
}

/**
 * The page to go back to after a successful connection, once: the remembered
 * starting page when it is not the page GitHub returned to. Always clears it.
 */
export function takeGithubConnectReturnPath(
  currentPathname: string,
  storage: ReturnStorage | null = sessionStore(),
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEYS.githubConnectReturn);
    storage.removeItem(STORAGE_KEYS.githubConnectReturn);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<{ path: string; expiresAt: number }>;
    if (typeof parsed.path !== "string" || typeof parsed.expiresAt !== "number" || parsed.expiresAt < Date.now()) {
      return null;
    }
    if (!isSameOriginPath(parsed.path)) return null;
    const target = new URL(parsed.path, "https://return.invalid");
    if (target.pathname === currentPathname) return null;
    target.searchParams.set(GITHUB_OUTCOME_PARAM, GITHUB_OUTCOME_CONNECTED);
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}
