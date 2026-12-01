// worker-engine/src/sandbox/proxy/media-request-replay-contract.ts
//
// Wire contract between the in-sandbox media MCP clients and the host media
// broker for "one logical paid media request, delivered at most once upstream".
//
// The broker can finish a paid generation and still lose the response on the
// way back to the sandbox (a reset on the sandbox ↔ edge leg, outside Studio).
// The client names its logical request with a key it generates once and resends
// unchanged on its own retry; the broker answers that retry from what it kept
// instead of paying the upstream again. Dependency-free: the MCP bundles import it.

/** Request header carrying the client's per-logical-request key (a UUID). */
export const MEDIA_REQUEST_KEY_HEADER = "x-studio-media-request-key";

/** Response header the broker sets when it answers from a kept result. */
export const MEDIA_REQUEST_REPLAYED_HEADER = "x-studio-media-replayed";

/**
 * Response header the broker sets on a successful answer it holds under the
 * request key. From then on the broker never sends that key upstream again,
 * however the answer ends, so asking for it again cannot pay twice.
 */
export const MEDIA_REQUEST_KEY_HELD_HEADER = "x-studio-media-request-key-held";

/**
 * Method of a replay request: the client asks for a lost answer again with this
 * method on the same create path and the same key, and no body. The broker
 * answers it only from what it kept and never calls the upstream for it. A
 * broker that does not know the contract (a rollback, an old replica) refuses
 * a GET on a media create path with 403 before any upstream call, so a replay
 * request can never become a second paid create on any broker version.
 */
export const MEDIA_REQUEST_REPLAY_METHOD = "GET";

/**
 * Broker rejection codes, sent as `{ error: { code } }`.
 * - IN_PROGRESS (409): the first attempt for this key is still running; ask
 *   again with the same key. Nothing new was paid for.
 * - RESULT_EXPIRED (410): the broker has no answer to hand over for this key —
 *   the kept copy expired or was too large, the upstream answer broke after it
 *   may already have been paid, or a replay request names a key it never saw.
 *   Sending the request upstream again could pay twice, so the broker refuses.
 * - INVALID_KEY (400): the header is present but not a UUID.
 */
export const MEDIA_REQUEST_IN_PROGRESS = "MEDIA_REQUEST_IN_PROGRESS";
export const MEDIA_REQUEST_RESULT_EXPIRED = "MEDIA_REQUEST_RESULT_EXPIRED";
export const MEDIA_REQUEST_INVALID_KEY = "MEDIA_REQUEST_INVALID_KEY";

export const MEDIA_REQUEST_IN_PROGRESS_STATUS = 409;
export const MEDIA_REQUEST_RESULT_EXPIRED_STATUS = 410;

const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The key as the broker accepts it, or null for anything else. */
export function parseMediaRequestKey(raw: string | null): string | null {
  if (raw === null) return null;
  const key = raw.trim().toLowerCase();
  return KEY_RE.test(key) ? key : null;
}

/** Reads the broker's rejection code from a parsed error body, if it is one of ours. */
export function mediaRequestReplayErrorCode(
  raw: unknown,
): typeof MEDIA_REQUEST_IN_PROGRESS | typeof MEDIA_REQUEST_RESULT_EXPIRED | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const error = (raw as { error?: unknown }).error;
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return code === MEDIA_REQUEST_IN_PROGRESS || code === MEDIA_REQUEST_RESULT_EXPIRED ? code : null;
}

/**
 * Is this client-side fetch failure a lost connection (the request may have
 * reached the broker and been paid for)? Only these are retried with the same
 * key; every other failure keeps its existing handling.
 */
export function isConnectionLostError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ECONNRESET" || code === "EPIPE" || code === "ConnectionClosed") return true;
  const message = error instanceof Error ? error.message : "";
  return message.includes("socket connection was closed unexpectedly");
}

/**
 * The answer was lost after the broker confirmed it holds the key — the
 * connection dropped, or the client's own timeout fired while the body was
 * still arriving — so the client may ask for it again only with a replay
 * request (MEDIA_REQUEST_REPLAY_METHOD) under the same key. Any other lost
 * connection keeps its existing handling.
 */
export class MediaAnswerLostError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "The media answer was lost on its way back", { cause });
    this.name = "MediaAnswerLostError";
  }
}

/** The client's own abort (its request timeout) of a fetch or a body read. */
function isAbortError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

/**
 * Wraps a lost connection or a client timeout during the body read as a lost
 * answer only when the response carried the broker's key-held header.
 */
export function heldAnswerLost(response: { headers: Headers }, error: unknown): MediaAnswerLostError | null {
  return response.headers.get(MEDIA_REQUEST_KEY_HELD_HEADER) === "1" &&
    (isConnectionLostError(error) || isAbortError(error))
    ? new MediaAnswerLostError(error)
    : null;
}
