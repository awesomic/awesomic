import * as v from "valibot";
import { type ApiNetworkPermit, apiNetworkBackoff, apiPathBackoff } from "../lib/api-network-backoff";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { secureUuid } from "../utils/uuid";
import { camelToSnake, snakeToCamel } from "./case";
import { apiErrorMessage } from "./error-message";
import { xhrFetch } from "./xhr-fetch";

/**
 * Exported because worker-served static paths (`/artifacts/...`) reach the API
 * origin, not the Vite dev server — an `<img src="/artifacts/...">` without this
 * prefix silently 404s in local dev.
 */
export const API_BASE = import.meta.env.VITE_API_URL || "/api";

/** 30s default matches backend step slot; long-running work streams via SSE, not HTTP response. */
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 3;
/** Exponential: 300 · 3^n — three attempts after the first (300ms, 900ms, 2700ms). */
const RETRY_BASE_MS = 300;
const RETRY_FACTOR = 3;
const inFlightGetRequests = new Map<string, Promise<unknown>>();
const schemaIds = new WeakMap<object, number>();
let nextSchemaId = 1;
let readGeneration = 0;

/**
 * Called when a request comes back 401, so every caller of `request` retires the
 * session the same way instead of each surfacing the server's wording to the
 * user. auth-store registers this at module load: client.ts cannot import the
 * store, because the store imports `ApiError` from here — so the dependency
 * points one way only.
 *
 * Resolves true only when the session really ended and is being retired. One
 * endpoint's 401 is not proof of that: the handler confirms with `/auth/me`, and
 * a live session resolves false so the screen stays where it is.
 */
export type UnauthorizedHandler = (path: string) => Promise<boolean>;

let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

/**
 * `/auth/` and `/invites/` are the store's own surface, where a 401 already means
 * something specific and is handled by the caller: `/auth/login` and
 * `/auth/register` answer 401 to mean "those credentials are wrong", which the
 * form renders inline, and the boot `/auth/me` check retires the session itself
 * so the shell decides where a signed-out visitor goes. Redirecting from the
 * transport would turn a wrong password into a redirect loop. The whole namespace
 * is excluded rather than an allowlist, so a new auth endpoint cannot start
 * redirecting from here by accident — an unknown 401 outside `/auth` still
 * redirects, which is the safe direction to fail.
 */
function isStoreOwnedAuthPath(path: string): boolean {
  return path.startsWith("/auth/") || path.startsWith("/invites/");
}

/**
 * What a caller may show when the session itself is what rejected the request.
 * The session is already being retired and the browser is navigating to
 * sign-in, so the server's wording ("Authentication required") is a transport
 * fact the person on this screen can do nothing about — and roughly sixty
 * call sites render `err.message` straight into a toast.
 *
 * Stated once here rather than guarded at each caller, so the technical
 * wording cannot reach a toast from a surface nobody remembered to fix.
 */
const SESSION_REJECTED_MESSAGE = "Your session ended. Sign in to continue.";

/**
 * What a caller may show when one endpoint answered 401 but `/auth/me` says the
 * session is alive. The user stays on this screen, so "your session ended"
 * would be false, and the server's wording is still a transport fact.
 */
const REQUEST_REJECTED_MESSAGE = "You don't have access to this right now.";

/**
 * The 401 step of `request()`, for a caller that must fetch outside it (a file
 * download reads bytes, not JSON): asks the registered handler whether the
 * session ended and returns the words to show, or null for a store-owned path.
 */
export async function reportUnauthorized(path: string): Promise<string | null> {
  if (isStoreOwnedAuthPath(path) || !unauthorizedHandler) return null;
  const sessionEnded = await unauthorizedHandler(path).catch(() => false);
  return sessionEnded ? SESSION_REJECTED_MESSAGE : REQUEST_REJECTED_MESSAGE;
}

export type ApiErrorBody =
  | { kind: "http"; status: number; body: unknown }
  | { kind: "schema_mismatch"; status: number; issues: v.BaseIssue<unknown>[]; received: unknown };

export class ApiError extends Error {
  /** Server-directed retry delay; callers choose whether the operation is safe to retry. */
  retryAfterMs?: number;
  status: number;
  body: unknown;
  kind: "http" | "schema_mismatch";
  issues?: v.BaseIssue<unknown>[];

  constructor(init: { status: number; body?: unknown } | ApiErrorBody) {
    let msg: string;
    let kind: "http" | "schema_mismatch" = "http";
    let issues: v.BaseIssue<unknown>[] | undefined;
    let body: unknown;
    let status: number;

    if ("kind" in init && init.kind === "schema_mismatch") {
      status = init.status;
      kind = "schema_mismatch";
      issues = init.issues;
      body = init.received;
      const preview = init.issues
        .slice(0, 3)
        .map((i) => `${i.path?.map((p) => String((p as { key?: unknown }).key ?? "?")).join(".") ?? "?"}: ${i.message}`)
        .join("; ");
      msg = `API schema mismatch: ${preview}${init.issues.length > 3 ? ` (+${init.issues.length - 3} more)` : ""}`;
    } else {
      status = (init as { status: number }).status;
      body = (init as { body?: unknown }).body;
      msg = apiErrorMessage(body) ?? `API error ${status}`;
    }

    super(msg);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.kind = kind;
    if (issues !== undefined) {
      this.issues = issues;
    }
  }
}

export interface RequestOptions extends Omit<RequestInit, "body" | "signal"> {
  body?: RequestInit["body"] | Record<string, unknown>;
  /** Per-request timeout in ms. Default 30_000. */
  timeout?: number;
  /** Number of retry attempts after the first failure. `false` disables retry. Default 3. */
  retry?: number | false;
  /**
   * Whether a 5xx the API itself answered (a JSON body) is retried. Default true.
   * `false` keeps retrying what never reached the API — a network error, a
   * timeout, a gateway's non-JSON 5xx during a deploy — and returns the API's
   * own answer from the first attempt, for a call whose retry would only meet
   * state the first attempt left behind (a cooldown, a claim).
   */
  retryAnsweredServerErrors?: boolean;
  /** Caller-owned abort. Abort here propagates as AbortError (no retry, §7 root cause over symptoms). */
  signal?: AbortSignal;
  /**
   * Optional Valibot schema. When provided, the JSON response is validated
   * (after case conversion) before return. On mismatch: throws
   * `ApiError({ kind: "schema_mismatch" })`. Omit for raw HTML/blob endpoints
   * or when backend shape is intentionally open.
   */
  schema?: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>;
  /**
   * Skip snake↔camel conversion on both request body and response. Use for
   * endpoints that return non-JSON, or payloads whose field names are domain
   * tokens (e.g. form_data keys) rather than TypeScript identifiers.
   */
  skipCaseConversion?: boolean;
  /**
   * Send no `Authorization` header, even when shared storage holds a session.
   *
   * The transport otherwise answers as the session every tab shares, which is
   * the wrong session for a call that must not act as the one another tab
   * installed. The browser's own cookie still travels with the request.
   */
  skipSharedAuth?: boolean;
  /**
   * Reports the request body's upload as bytes sent of bytes total, for a send someone watches
   * (a message with files). The request then goes over `XMLHttpRequest`, the only browser API
   * with upload progress; status, retries and errors read exactly as they do over `fetch`.
   */
  onUploadProgress?: (loaded: number, total: number) => void;
}

const sleep = (ms: number) => new Promise<void>((r) => globalThis.setTimeout(r, ms));

const isRetriableStatus = (status: number) => status >= 500 && status <= 599;

/**
 * The worker's code on a 504 whose external service did not answer in time. Mirrors
 * `EXTERNAL_SERVICE_TIMEOUT_CODE` in `worker-engine/src/shared/errors.ts` (pinned by a parity test).
 */
export const EXTERNAL_SERVICE_TIMEOUT_CODE = "EXTERNAL_SERVICE_TIMEOUT";

/**
 * That 504 means the worker already waited out its whole budget for the slower service (15 s for
 * the Marketplace), so another try stacks the wait again instead of recovering — four tries kept a
 * panel loading for a minute. It still feeds the 5xx backoffs like any other 5xx; only the retry is
 * skipped, and the caller shows its own error and Retry. Any other 504 (a gateway, a Studio job
 * timeout) can be transient and keeps its retries.
 */
const isUpstreamTimeoutBody = (body: unknown) =>
  typeof body === "object" && body !== null && "code" in body && body.code === EXTERNAL_SERVICE_TIMEOUT_CODE;

// Every Studio API error is JSON; a gateway or proxy in front of it answers
// with HTML or nothing. A JSON 5xx means the host is up and one route failed.
const isJsonResponse = (res: Response) => /[/+]json\b/i.test(res.headers?.get("Content-Type") ?? "");

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The body-integrity header `request()` sends and the server verifies when present. */
const BODY_SHA256_HEADER = "X-Awesomic-Body-SHA256";

/**
 * The body-integrity header for a JSON body sent outside `request()`: the same
 * SHA-256 of the exact bytes, so the server can detect an intermediary that
 * mutated them. Empty when the body is empty or `crypto.subtle` is missing (the
 * server then checks the length only).
 */
export async function bodyIntegrityHeaders(body: string): Promise<Record<string, string>> {
  if (body.length === 0) return {};
  try {
    return { [BODY_SHA256_HEADER]: await sha256Hex(body) };
  } catch {
    // crypto.subtle missing (very old browsers, non-secure context).
    return {};
  }
}

function requestCoalescingKey(path: string, options?: RequestOptions): string | null {
  if ((options?.method ?? "GET").toUpperCase() !== "GET" || options?.signal || options?.body !== undefined) return null;
  const schema = options?.schema;
  let schemaId = 0;
  if (schema) {
    schemaId = schemaIds.get(schema) ?? nextSchemaId++;
    schemaIds.set(schema, schemaId);
  }
  const headers = [...new Headers(options?.headers).entries()].sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([
    path,
    readGeneration,
    localStorage.getItem(STORAGE_KEYS.authToken),
    options?.timeout ?? DEFAULT_TIMEOUT_MS,
    options?.retry ?? DEFAULT_RETRIES,
    options?.retryAnsweredServerErrors !== false,
    options?.skipCaseConversion === true,
    schemaId,
    headers,
    options?.cache,
    options?.mode,
    options?.redirect,
    options?.referrer,
    options?.referrerPolicy,
    options?.integrity,
    options?.keepalive,
  ]);
}

export function request<T>(path: string, options?: RequestOptions): Promise<T> {
  if ((options?.method ?? "GET").toUpperCase() !== "GET") {
    invalidateCoalescedGets();
    const mutation = executeRequest<T>(path, options);
    void mutation.then(invalidateCoalescedGets, invalidateCoalescedGets);
    return mutation;
  }
  const coalescingKey = requestCoalescingKey(path, options);
  if (coalescingKey === null) return executeRequest<T>(path, options);
  const existing = inFlightGetRequests.get(coalescingKey);
  const degradedAtStart = apiNetworkBackoff.getSnapshot().degraded;
  if (degradedAtStart && existing) return existing as Promise<T>;

  let pending: Promise<T>;
  const markDegraded = () => inFlightGetRequests.set(coalescingKey, pending);
  pending = executeRequest<T>(path, options, markDegraded);
  if (degradedAtStart) markDegraded();
  const clear = () => {
    if (inFlightGetRequests.get(coalescingKey) === pending) inFlightGetRequests.delete(coalescingKey);
  };
  void pending.then(clear, clear);
  return pending;
}

function invalidateCoalescedGets(): void {
  readGeneration += 1;
  inFlightGetRequests.clear();
}

async function executeRequest<T>(path: string, options?: RequestOptions, markDegraded?: () => void): Promise<T> {
  const url = `${API_BASE}${path}`;
  const {
    timeout = DEFAULT_TIMEOUT_MS,
    retry,
    retryAnsweredServerErrors = true,
    signal: callerSignal,
    body: rawBody,
    headers: callerHeaders,
    method,
    schema,
    skipCaseConversion,
    skipSharedAuth,
    onUploadProgress,
    ...rest
  } = options ?? {};
  callerSignal?.throwIfAborted();
  const skip = skipCaseConversion === true;
  const maxAttempts = retry === false ? 1 : 1 + (retry ?? DEFAULT_RETRIES);

  // A FormData body names its own multipart boundary; a JSON type here would hide the boundary
  // and the server could not read the parts.
  const baseHeaders: Record<string, string> = rawBody instanceof FormData ? {} : { "Content-Type": "application/json" };
  const token = skipSharedAuth ? null : localStorage.getItem(STORAGE_KEYS.authToken);
  if (token) baseHeaders.Authorization = `Bearer ${token}`;

  const mergedHeaders: Record<string, string> = {
    ...baseHeaders,
    ...(callerHeaders as Record<string, string> | undefined),
  };

  // Idempotency-Key: one key per logical request, reused across retries so the
  // server's UNIQUE(idempotency_key) constraint dedupes a network-retry-induced
  // double POST. Skip for GET (no server mutation) and never override a caller
  // that set its own.
  const upperMethod = (method ?? "GET").toUpperCase();
  const backoffPath = path.split("?")[0] ?? path;
  if (upperMethod !== "GET" && !("Idempotency-Key" in mergedHeaders) && !("idempotency-key" in mergedHeaders)) {
    mergedHeaders["Idempotency-Key"] = secureUuid();
  }

  // Request body: plain objects get camel→snake + JSON.stringify. BodyInit
  // (string / FormData / Blob / ArrayBuffer / URLSearchParams) passes through —
  // callers who hand-stringify their payload own the wire shape themselves.
  const isPlainObject = rawBody != null && typeof rawBody === "object" && rawBody.constructor === Object;
  const body = isPlainObject
    ? JSON.stringify(skip ? rawBody : camelToSnake(rawBody as Record<string, unknown>))
    : (rawBody as BodyInit | null | undefined);

  // Body integrity: a SHA-256 of the wire bytes lets the server detect any
  // intermediary (Cloudflare WAF, Caddy, transform rule, runtime quirk) that
  // mutates the body — including modifications that update Content-Length to
  // match. Caught a silent strip of digit substrings in registration bodies
  // earlier today (autologin1778097490@example.com → autologin@example.com)
  // that left JSON syntactically valid and sailed past every other check.
  if (typeof body === "string" && body.length > 0) {
    try {
      mergedHeaders[BODY_SHA256_HEADER] = await sha256Hex(body);
    } catch {
      // crypto.subtle missing (very old browsers, non-secure context) — skip
      // the header. Server falls back to length-only verification.
    }
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    callerSignal?.throwIfAborted();
    const pathHold = upperMethod === "GET" ? apiPathBackoff.wait(backoffPath, callerSignal) : null;
    if (pathHold) await pathHold;
    const networkPermit: ApiNetworkPermit | null =
      upperMethod === "GET" ? await apiNetworkBackoff.acquire(callerSignal) : null;
    let networkPermitSettled = false;
    const timeoutCtrl = new AbortController();
    const timeoutId = timeout > 0 ? globalThis.setTimeout(() => timeoutCtrl.abort(), timeout) : undefined;
    // Forward the caller's own abort reason instead of a bare abort() — a bare
    // call defaults to a generic "AbortError" DOMException, discarding
    // whatever reason the caller's signal actually carried (mirrors
    // api-network-backoff.ts's `abortReason`). The internal timeout above has
    // no caller reason to discard, so it stays a bare abort() — several
    // callers (e.g. runtime-server-app.ts's `describeServerListError`) key
    // off the resulting default AbortError name to show a timeout message.
    const onCallerAbort = () =>
      timeoutCtrl.abort(callerSignal?.reason ?? new DOMException("The operation was aborted", "AbortError"));
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const res = onUploadProgress
        ? await xhrFetch(
            url,
            {
              ...(method !== undefined && { method }),
              // A stream body has no upload progress to report, so no caller pairs the two.
              ...(body !== undefined && body !== null && { body: body as XMLHttpRequestBodyInit }),
              credentials: "include",
              headers: mergedHeaders,
              signal: timeoutCtrl.signal,
            },
            onUploadProgress,
          )
        : await fetch(url, {
            ...rest,
            ...(method !== undefined && { method }),
            ...(body !== undefined && body !== null && { body }),
            credentials: "include",
            headers: mergedHeaders,
            signal: timeoutCtrl.signal,
          });

      // A non-5xx answer, 4xx included, ends this path's own backoff.
      if (networkPermit && !isRetriableStatus(res.status)) apiPathBackoff.reportAnswered(backoffPath);
      if (!res.ok) {
        if (networkPermit && isRetriableStatus(res.status)) {
          if (isJsonResponse(res)) {
            // The API answered, so it is reachable: only this path waits.
            apiPathBackoff.reportFailure(backoffPath);
            apiNetworkBackoff.reportSuccess(networkPermit);
          } else {
            apiNetworkBackoff.reportFailure(networkPermit);
            markDegraded?.();
          }
          networkPermitSettled = true;
        }
        // Read once: here when the body decides the retry, otherwise after it.
        let errBody: unknown =
          res.status === 504 && isJsonResponse(res) ? await res.json().catch(() => null) : undefined;
        if (
          isRetriableStatus(res.status) &&
          !isUpstreamTimeoutBody(errBody) &&
          attempt < maxAttempts - 1 &&
          (retryAnsweredServerErrors || !isJsonResponse(res))
        ) {
          if (!networkPermit) await sleep(RETRY_BASE_MS * RETRY_FACTOR ** attempt);
          continue;
        }
        if (errBody === undefined) errBody = await res.json().catch(() => null);
        const error = new ApiError({ status: res.status, body: errBody });
        // 401 is not retriable, so this fires once per request rather than once
        // per attempt. The caller's own handling still runs: the error below is
        // thrown either way, after the session check, with wording that matches
        // its outcome — whatever the server called the failure is not news the
        // user can act on.
        if (res.status === 401) {
          // The server answered, so this request's recovery-probe slot is done.
          // Hand it back before the session check: that check is itself a GET
          // and would otherwise wait behind this very permit forever.
          if (networkPermit && !networkPermitSettled) {
            apiNetworkBackoff.release(networkPermit);
            networkPermitSettled = true;
          }
          const message = await reportUnauthorized(path);
          if (message) error.message = message;
        }
        const retryAfter = res.headers?.get("Retry-After");
        if (res.status === 429 && retryAfter && /^\d+$/.test(retryAfter)) {
          const seconds = Number(retryAfter);
          if (Number.isSafeInteger(seconds)) error.retryAfterMs = seconds * 1000;
        }
        throw error;
      }

      if (networkPermit) {
        apiNetworkBackoff.reportSuccess(networkPermit);
        networkPermitSettled = true;
      }

      if (res.status === 204) return undefined as T;

      const raw = await res.json();
      const data = skip ? raw : snakeToCamel<unknown>(raw);

      if (schema) {
        const parsed = v.safeParse(schema, data);
        if (!parsed.success) {
          // Schema mismatch is deterministic — throw through so retry loop's
          // instanceof ApiError branch short-circuits further attempts.
          throw new ApiError({
            kind: "schema_mismatch",
            status: res.status,
            issues: parsed.issues,
            received: data,
          });
        }
        return parsed.output as T;
      }

      return data as T;
    } catch (err) {
      lastError = err;

      // Caller-initiated abort must propagate immediately (§7: don't mask a
      // cancel with a retry loop — the consumer has moved on).
      if (callerSignal?.aborted) throw err;

      // ApiError from non-5xx or schema_mismatch: already thrown above. 5xx that
      // exhausted retries: rethrow. Schema mismatch is deterministic — never retry.
      if (err instanceof ApiError) throw err;

      // A recovery probe that never received a successful HTTP response must
      // open the next backoff window. Caller cancellation is handled above and
      // deliberately releases the probe immediately instead.
      if (networkPermit?.probe && !networkPermitSettled) {
        apiNetworkBackoff.reportFailure(networkPermit);
        networkPermitSettled = true;
      }

      // Network error OR internal timeout: retry if budget remains.
      if (attempt < maxAttempts - 1) {
        await sleep(RETRY_BASE_MS * RETRY_FACTOR ** attempt);
        continue;
      }
      throw err;
    } finally {
      if (timeoutId !== undefined) globalThis.clearTimeout(timeoutId);
      callerSignal?.removeEventListener("abort", onCallerAbort);
      if (networkPermit && !networkPermitSettled) apiNetworkBackoff.release(networkPermit);
    }
  }

  throw lastError;
}
