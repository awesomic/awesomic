import type { NavigateFunction } from "react-router-dom";
import { secureUuid } from "../utils/uuid";
import { AUTH_RETURN_TO_QUERY } from "./auth-return-to";
import {
  buildNewTaskPathForDraft,
  LOGIN_PATH,
  normalizeNewTaskDraft,
  SIGNUP_PATH,
  STUDIO_HOME_PATH,
} from "./new-task-draft";
import { EXPLORE_PATH, isExplorePath } from "./new-task-path";
import { STORAGE_KEYS } from "./storage-keys";
import { TREND_COPY_PARAM } from "./trends-url-state";

/** The one name for the signed-out call to action: the Explore header button and the composer's send button. */
export const START_CREATING_LABEL = "Start creating";

/** The header's button for a visitor who already has an account. */
export const SIGN_IN_LABEL = "Sign in";

/**
 * Longest percent-encoded prompt carried in the sign-up URL. Anything longer travels in the
 * stash alone: a URL past what servers and proxies accept would lose the page, not just the prompt.
 */
const MAX_PROMPT_QUERY_LENGTH = 6000;

/** How long a first prompt waits for its sign-up: the same hour a Remix intent gets. */
const PENDING_PROMPT_TTL_MS = 60 * 60 * 1000;

/** The legacy Trends route; it redirects into the Made with Awesomic catalog and keeps the whole query. */
const TRENDS_RESUME_PATH = "/trends";

export interface StartCreatingOptions {
  /** The Explore address the account should land on (a Match Now link's picks); the prompt rides along as usual. */
  returnTo?: string | null;
}

/**
 * Where "Start creating" sends a signed-out visitor: the sign-up page, carrying the prompt they
 * already typed. The auth pages show it ("Your prompt is saved.") and, once the visitor is in,
 * land on Explore with it back in the composer.
 */
export function buildStartCreatingPath(
  prompt: string | null | undefined,
  authPath: string = SIGNUP_PATH,
  { returnTo = null }: StartCreatingOptions = {},
): string {
  const query: string[] = [];
  const text = normalizeNewTaskDraft(prompt);
  const encoded = text ? encodeURIComponent(text) : "";
  if (encoded && encoded.length <= MAX_PROMPT_QUERY_LENGTH) query.push(`prompt=${encoded}`);
  if (returnTo) query.push(`${AUTH_RETURN_TO_QUERY}=${encodeURIComponent(returnTo)}`);
  return query.length > 0 ? `${authPath}?${query.join("&")}` : authPath;
}

/** The same trip for a visitor who already has an account: the sign-in page, carrying the prompt. */
export function buildSignInPath(prompt: string | null | undefined, options: StartCreatingOptions = {}): string {
  return buildStartCreatingPath(prompt, LOGIN_PATH, options);
}

/**
 * Keeps the prompt for the page the sign-up ends on. The URL carries it through a sign-up in this
 * tab, but the email-verification link opens a fresh page, and an unowned draft does not survive the
 * sign-in wipe — this stash does. Each stash has its own nonce: the landing page takes it only when the
 * arrival's marker names that nonce (`takePendingStartPrompt`), so a marker left in history, a copied
 * link or a stale tab can never take a newer stash.
 */
export function stashPendingStartPrompt(
  prompt: string | null | undefined,
  { keepRemix = false }: { keepRemix?: boolean } = {},
): void {
  const text = normalizeNewTaskDraft(prompt);
  try {
    // A plain start replaces the whole pending action: a Remix the visitor abandoned earlier must not
    // follow an unrelated prompt through sign-up. Only the Remix entry point, which has just chosen its
    // project, keeps the intent it stashed.
    if (!keepRemix) localStorage.removeItem(STORAGE_KEYS.trendsCloneIntent);
    // A new start with nothing typed replaces the older one: a prompt the visitor erased must not come
    // back after sign-up, next to whatever they started this time.
    if (!text) {
      localStorage.removeItem(STORAGE_KEYS.pendingStartPrompt);
      removeStartClaim();
      return;
    }
    const nonce = secureUuid();
    localStorage.setItem(
      STORAGE_KEYS.pendingStartPrompt,
      JSON.stringify({ prompt: text, nonce, email: null, expiresAt: Date.now() + PENDING_PROMPT_TTL_MS }),
    );
    // This tab made the stash; no other tab holds it unless the sign-up form names a matching email.
    sessionStorage.setItem(STORAGE_KEYS.pendingStartClaim, nonce);
  } catch {
    // Storage may be unavailable in private/embedded contexts; the URL still carries the prompt.
  }
}

interface PendingStart {
  prompt: string;
  nonce: string;
  /** The address the sign-up or sign-in form named, so the tab the verification link opens can tell it is the same person. */
  email: string | null;
}

function normalizeEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function readStartClaim(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEYS.pendingStartClaim);
  } catch {
    return null;
  }
}

function removeStartClaim(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.pendingStartClaim);
  } catch {
    // Storage may be unavailable; nothing was claimed then.
  }
}

/**
 * Whether the person at this page made the stash: this tab made it, or the signed-in account is the one
 * whose email the sign-up form named. A stash another visitor left on a shared browser is neither, so a
 * later person who signs in never receives it.
 */
function ownsPendingStart(pending: PendingStart, signedInEmail: string | null | undefined): boolean {
  if (readStartClaim() === pending.nonce) return true;
  const email = normalizeEmail(signedInEmail);
  return email !== null && pending.email === email;
}

function parsePendingStart(raw: string | null): PendingStart | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { prompt?: unknown; nonce?: unknown; email?: unknown; expiresAt?: unknown };
    if (typeof parsed.prompt !== "string" || typeof parsed.nonce !== "string" || typeof parsed.expiresAt !== "number") {
      return null;
    }
    const prompt = normalizeNewTaskDraft(parsed.prompt);
    const email = typeof parsed.email === "string" ? normalizeEmail(parsed.email) : null;
    return parsed.expiresAt < Date.now() || !prompt ? null : { prompt, nonce: parsed.nonce, email };
  } catch {
    return null;
  }
}

function readPendingStart(): PendingStart | null {
  try {
    return parsePendingStart(localStorage.getItem(STORAGE_KEYS.pendingStartPrompt));
  } catch {
    return null;
  }
}

/**
 * Read the stashed prompt without clearing it: the auth pages show it, the landing page still takes it.
 * Only this tab's own stash shows; a prompt another visitor left on this browser is not shown to the next.
 */
export function peekPendingStartPrompt(): string | null {
  const pending = readPendingStart();
  return pending && ownsPendingStart(pending, null) ? pending.prompt : null;
}

/**
 * The nonce of the waiting stash, which the arrival's marker has to name; null when none waits or the
 * person at this page did not make it (`signedInEmail` is the account that just signed in, when known).
 */
export function peekPendingStartNonce(signedInEmail?: string | null): string | null {
  const pending = readPendingStart();
  return pending && ownsPendingStart(pending, signedInEmail) ? pending.nonce : null;
}

/**
 * Remembers which address the sign-up or sign-in form named, so the tab an email-verification link opens
 * (which did not make the stash) can tell the account that verified is the same person. No stash, no change.
 */
export function bindPendingStartToEmail(email: string | null | undefined): void {
  const bound = normalizeEmail(email);
  const raw = (() => {
    try {
      return localStorage.getItem(STORAGE_KEYS.pendingStartPrompt);
    } catch {
      return null;
    }
  })();
  const pending = parsePendingStart(raw);
  if (!bound || !pending || !ownsPendingStart(pending, null)) return;
  try {
    const stored = JSON.parse(raw as string) as Record<string, unknown>;
    localStorage.setItem(STORAGE_KEYS.pendingStartPrompt, JSON.stringify({ ...stored, email: bound }));
  } catch {
    // Storage may be unavailable; the same-tab claim still covers a sign-up that finishes here.
  }
}

function removePendingStart(): void {
  removeStartClaim();
  try {
    localStorage.removeItem(STORAGE_KEYS.pendingStartPrompt);
  } catch {
    // Storage may be unavailable; nothing was stashed then.
  }
}

/** Read and clear the stashed prompt whatever its nonce (one-shot); null when none is waiting or it has expired. */
export function consumePendingStartPrompt(): string | null {
  const pending = readPendingStart();
  removePendingStart();
  return pending?.prompt ?? null;
}

/**
 * Take the stashed prompt only when `nonce` is the one its sign-up marked and the person at this page made
 * the stash (this tab, or the signed-in `email` the sign-up form named); any other marker leaves it alone.
 */
export function takePendingStartPrompt(nonce: string, signedInEmail?: string | null): string | null {
  const pending = readPendingStart();
  if (!pending || pending.nonce !== nonce || !ownsPendingStart(pending, signedInEmail)) return null;
  removePendingStart();
  return pending.prompt;
}

/**
 * Drops both signed-out stashes. Signing out is the one retirement that must leave neither behind: a
 * stash waits for the person who made it, and the next account on this browser must not find it.
 */
export function clearSignedOutStarts(): void {
  try {
    localStorage.removeItem(STORAGE_KEYS.pendingStartPrompt);
    localStorage.removeItem(STORAGE_KEYS.trendsCloneIntent);
    removeStartClaim();
  } catch {
    // Storage may be unavailable; nothing was stashed then.
  }
}

/**
 * A signed-out visitor presses "Start creating": the prompt is kept, then the sign-up page opens with it.
 * `keepRemix` is for the Remix entry point only, which stashes its project just before and keeps it.
 */
export function startCreating(
  navigate: NavigateFunction,
  prompt: string | null | undefined,
  authPath: string = SIGNUP_PATH,
  { keepRemix = false, returnTo = null }: { keepRemix?: boolean } & StartCreatingOptions = {},
): void {
  stashPendingStartPrompt(prompt, { keepRemix });
  navigate(buildStartCreatingPath(prompt, authPath, { returnTo }));
}

/** The marker an arrival after sign-up carries: `?resume=<nonce of the stash that waits for the composer>`. */
export const START_RESUME_PARAM = "resume";

/** The nonce an address names, or null when it carries no marker. */
export function readStartResume(params: URLSearchParams): string | null {
  return params.get(START_RESUME_PARAM) || null;
}

function markStartResume(path: string, nonce: string): string {
  const url = new URL(path, "http://resume.invalid");
  url.searchParams.set(START_RESUME_PARAM, nonce);
  return `${url.pathname}${url.search}`;
}

/** The nonce a destination already carries (a social sign-in fixes its return path beforehand). */
function startResumeOf(destination: string): string | null {
  return readStartResume(new URL(destination, "http://resume.invalid").searchParams);
}

/**
 * The page a finished sign-up opens on. With a Remix it is the Trends link (`/trends?copy=…`), which
 * the app already redirects into the catalog that queues the project as the composer chip; `prompt`
 * rides along and fills the composer. With only a prompt it is Explore. `resume` is the nonce of the stash
 * that waits for the composer: only an arrival that names it takes that stash, so a tab left on
 * "Account created", a later visit, a marker left in history or a draft written since never does.
 */
export function buildExploreResumePath({
  prompt,
  copy,
  resume = null,
}: {
  prompt?: string | null;
  copy?: string | null;
  resume?: string | null;
}): string {
  const text = normalizeNewTaskDraft(prompt);
  if (!copy) {
    const base = buildNewTaskPathForDraft(text);
    return resume ? markStartResume(base, resume) : base;
  }
  const params = new URLSearchParams({ [TREND_COPY_PARAM]: copy });
  if (text) params.set("prompt", text);
  if (resume) params.set(START_RESUME_PARAM, resume);
  return `${TRENDS_RESUME_PATH}?${params.toString()}`;
}

/** The path part of a same-origin destination (no query, no hash). */
export function destinationPath(destination: string): string {
  try {
    return new URL(destination, "http://resume.invalid").pathname;
  } catch {
    return destination;
  }
}

/** The prompt a destination already carries, when it is the new-task page: the sign-up URL's own copy of it. */
export function promptCarriedBy(destination: string): string | null {
  try {
    const url = new URL(destination, "http://resume.invalid");
    return isExplorePath(url.pathname) ? url.searchParams.get("prompt") : null;
  } catch {
    return null;
  }
}

/**
 * Where a sign-up ends when a prompt waits in the stash (`nonce`): the studio root sends a member to their
 * home, so it becomes Explore, and Explore (with a prompt in its address too) gets the marker that lets its
 * composer take that stash. Any other page the visitor asked for stays as it is.
 */
export function withPendingStartLanding(destination: string, nonce: string | null): string {
  if (!nonce) return destination;
  if (destination === STUDIO_HOME_PATH) return markStartResume(EXPLORE_PATH, nonce);
  return isExplorePath(destinationPath(destination)) ? markStartResume(destination, nonce) : destination;
}

/**
 * Whether a sign-in destination is one that makes room for what the visitor started signed out: the studio
 * root and the new-task page. Any other page (an invite, a `returnTo` the visitor was sent to sign in for,
 * a consent screen) is where they asked to go, and the stashes give way to it.
 */
export function makesRoomForSignedOutStart(destination: string): boolean {
  return destination === STUDIO_HOME_PATH || isExplorePath(destinationPath(destination));
}

/**
 * A social sign-in leaves the page and lands on a path fixed beforehand, so a Remix chosen while signed
 * out has to be in that path. Only the studio root and the new-task page make room for it; a page the
 * visitor was sent to sign in for (a consent screen, a guarded route) stays where it is.
 */
export function withRemixResume(destination: string, itemId: string | null | undefined): string {
  if (!itemId) return destination;
  return makesRoomForSignedOutStart(destination)
    ? buildExploreResumePath({
        copy: itemId,
        prompt: promptCarriedBy(destination),
        resume: startResumeOf(destination),
      })
    : destination;
}
