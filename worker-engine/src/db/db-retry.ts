/**
 * Transient-DB-error classification + retry-with-backoff.
 *
 * Why this exists: under burst load (many concurrent agent turns + the
 * crawl-worker + cost-aggregator + HTTP API all drawing from one pool), a
 * `pool.query` can fail with `Connection terminated due to connection timeout`
 * — node-postgres' message when `connectionTimeoutMillis` elapses before a
 * connection frees up. That blip is transient: the very next attempt usually
 * succeeds. Before this helper, such a blip threw straight up the agent-turn
 * stack and was fatal to a multi-minute generation (prod incident 2026-05-27).
 *
 * Retrying ONLY transient connection errors keeps data/constraint errors
 * (FK/unique/syntax) fast-failing — retrying those can never help.
 */

/** SQLSTATE codes that mean "connection/server hiccuped; a retry may succeed". */
const TRANSIENT_PG_CODES = new Set([
  "08000", // connection_exception
  "08003", // connection_does_not_exist
  "08006", // connection_failure
  "57P01", // admin_shutdown
  "57P03", // cannot_connect_now
]);

/** node-postgres pool / socket messages that signal a transient connectivity blip. */
const TRANSIENT_MESSAGE_FRAGMENTS = [
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "timeout exceeded when trying to connect",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
];

/** SQLSTATE 23503 — foreign_key_violation. */
const FK_VIOLATION_CODE = "23503";

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : "";
}

/** A connectivity blip that a retry can plausibly recover from. */
export function isTransientDbError(err: unknown): boolean {
  if (err == null) return false;
  const code = errorCode(err);
  if (code && TRANSIENT_PG_CODES.has(code)) return true;
  const message = errorMessage(err);
  return TRANSIENT_MESSAGE_FRAGMENTS.some((fragment) => message.includes(fragment));
}

/**
 * A foreign-key constraint violation. Pass `constraint` to match a specific
 * one (e.g. `agent_messages_parent_id_fkey`) — pg sets `err.constraint`.
 */
export function isForeignKeyViolation(err: unknown, constraint?: string): boolean {
  if (errorCode(err) !== FK_VIOLATION_CODE) return false;
  if (!constraint) return true;
  const named =
    err && typeof err === "object" && "constraint" in err ? (err as { constraint?: unknown }).constraint : undefined;
  return named === constraint;
}

export interface DbRetryOptions {
  /** Total attempts including the first. Default 3. */
  attempts?: number;
  /** Base backoff; attempt N waits `baseDelayMs * 2^(N-1)`. Default 50. Pass 0 in tests. */
  baseDelayMs?: number;
  /** Observability hook fired before each retry (not before the first try). */
  onRetry?: (err: unknown, attempt: number) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn`, retrying with exponential backoff only while it throws a
 * transient connection error. Non-transient errors rethrow immediately.
 */
export async function withDbRetry<T>(fn: () => Promise<T>, options?: DbRetryOptions): Promise<T> {
  const attempts = options?.attempts ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 50;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientDbError(err)) throw err;
      options?.onRetry?.(err, attempt);
      if (baseDelayMs > 0) await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}
