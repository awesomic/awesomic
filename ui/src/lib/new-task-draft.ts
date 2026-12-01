import { buildDocsAttributionNewTaskPath } from "./docs-attribution";
import { EXPLORE_PATH } from "./new-task-path";
import { isSameOriginPath } from "./same-origin-path";

/** My Tasks: where "/" sends Marketplace clients (`studioLandingPath`). */
export const HOME_PATH = "/board";

/**
 * Where "go home" lands a signed-in user: the studio root, which App.tsx resolves
 * per account (`useStudioLanding` — My Tasks for Marketplace clients, Recents,
 * or New before the first chat).
 */
export const STUDIO_HOME_PATH = "/";

/** The sign-in page. */
export const LOGIN_PATH = "/login";

/** The signup page: the same auth page as `LOGIN_PATH`, opened on "Create your account". */
export const SIGNUP_PATH = "/signup";

const RETURN_TO_QUERY = "return_to";

export function normalizeNewTaskDraft(draft: string | null | undefined): string | null {
  const prompt = draft?.trim();
  return prompt ? prompt : null;
}

export function buildNewTaskPathForDraft(draft: string | null | undefined): string {
  const prompt = normalizeNewTaskDraft(draft);
  if (!prompt) return EXPLORE_PATH;
  return `${EXPLORE_PATH}?prompt=${encodeURIComponent(prompt)}`;
}

/**
 * The `return_to` a lost session was redirected with, when it is safe to follow.
 * An off-origin or relative value is dropped rather than repaired: the caller
 * falls back to the ordinary post-login destination instead of navigating
 * somewhere the user did not ask for.
 */
export function readReturnToPath(params?: URLSearchParams): string | null {
  if (!params) return null;
  const raw = params.get(RETURN_TO_QUERY);
  return raw && isSameOriginPath(raw) ? raw : null;
}

/**
 * Post-login / post-verify destination.
 *
 * A `return_to` outranks both fallbacks: the expired-session redirect writes it
 * to put the user back on the exact page they were on, with its query and hash.
 * Preferring it over the docs funnel does not cost attribution — the topic was
 * already captured into sessionStorage by `captureDocsAttribution`, and this
 * fallback only ever re-propagated it along the URL.
 *
 * With no `return_to`, a carried draft routes to the composer with the prompt
 * (the funnel goal); without one, fall back to the studio home
 * (`STUDIO_HOME_PATH`, which App.tsx resolves per account). This keeps the
 * prompt-preservation flow while NOT redirecting every returning user with no
 * draft into an empty, paywall-gated composer.
 */
export function buildPostLoginDestination(draft: string | null | undefined, params?: URLSearchParams): string {
  const returnTo = readReturnToPath(params);
  if (returnTo) return returnTo;
  const docsDestination = params ? buildDocsAttributionNewTaskPath(params) : null;
  if (docsDestination) return docsDestination;
  return normalizeNewTaskDraft(draft) ? buildNewTaskPathForDraft(draft) : STUDIO_HOME_PATH;
}
