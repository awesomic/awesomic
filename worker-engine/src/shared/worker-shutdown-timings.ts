/**
 * How long a deploy lets the worker drain before it is replaced.
 *
 * One number drives all of it: the Compose `stop_grace_period`, which both
 * compose files read from `WORKER_STOP_GRACE_SECONDS` and also hand to the
 * worker under the same name. The worker derives its own deadlines from that
 * budget, so the turn grace, the process deadline and Docker's SIGKILL always
 * move together and Docker never kills the worker while a turn is still saving.
 *
 *   stop grace = turn grace + abort settle + remaining shutdown phases + Docker margin
 *
 * At the old fixed 130 s this yields the old 60 s turn grace and 120 s deadline.
 */

export const WORKER_STOP_GRACE_ENV = "WORKER_STOP_GRACE_SECONDS";

/**
 * 10 minutes for running turns to finish on their own, plus the fixed 70 s
 * below. Keep in sync with the `${WORKER_STOP_GRACE_SECONDS:-…}` default in
 * `docker-compose.yml` (pinned by `__tests__/main-shutdown.test.ts`), so a
 * local stop stays quick. Production defaults to the maximum instead.
 */
export const DEFAULT_WORKER_STOP_GRACE_SECONDS = 670;

/**
 * About 30 minutes for running turns plus the fixed 70 s: the
 * `docker-compose.prod.yml` default. A release stops the old worker slot in the
 * background (scripts/worker-handover.sh), so no deploy step waits for this.
 */
export const MAX_WORKER_STOP_GRACE_SECONDS = 1_900;

/** A turn still running after the turn grace is aborted and gets this long to save its work. */
const AGENT_WORKER_ABORT_SETTLE_MS = 45_000;
/** Memory refresh fence, HTTP stop, queue/crawl/video drains and pool closes after the settle. */
const SHUTDOWN_PHASES_RESERVE_MS = 15_000;
/** Between the process's own forced exit and Docker's SIGKILL. */
const DOCKER_KILL_MARGIN_MS = 10_000;

export const MIN_WORKER_STOP_GRACE_SECONDS =
  (AGENT_WORKER_ABORT_SETTLE_MS + SHUTDOWN_PHASES_RESERVE_MS + DOCKER_KILL_MARGIN_MS) / 1_000;

export interface WorkerShutdownTimings {
  /** The process forces its own exit after this, inside Docker's stop grace. */
  shutdownTimeoutMs: number;
  /** In-flight turns finish on their own for up to this long, with HTTP still serving them. */
  turnFinishGraceMs: number;
  /** Turns still running after the grace are aborted and get this long to save. */
  abortSettleMs: number;
  /** Set when the configured value was unusable and the worker clamped or defaulted it. */
  configWarning: string | null;
}

/**
 * Parses `WORKER_STOP_GRACE_SECONDS` once, at worker boot. Unset means the
 * default. A bad value is reported, never a reason to refuse to boot: by the
 * time the new worker starts the old one has already drained, so a refusal
 * would take Production down. Unparseable means the default; above the maximum
 * is capped (Docker then waits longer than the worker needs); below the minimum
 * shrinks the turn grace, then the abort settle, so the deadlines still end
 * inside the stop grace Docker actually uses.
 */
export function resolveWorkerShutdownTimings(raw: string | undefined): WorkerShutdownTimings {
  const value = raw?.trim();
  const parsed = value ? (/^\d+$/.test(value) ? Number(value) : Number.NaN) : DEFAULT_WORKER_STOP_GRACE_SECONDS;
  const seconds = Number.isNaN(parsed)
    ? DEFAULT_WORKER_STOP_GRACE_SECONDS
    : Math.min(MAX_WORKER_STOP_GRACE_SECONDS, parsed);
  const shutdownTimeoutMs = Math.max(0, seconds * 1_000 - DOCKER_KILL_MARGIN_MS);
  const abortSettleMs = Math.min(
    AGENT_WORKER_ABORT_SETTLE_MS,
    Math.max(0, shutdownTimeoutMs - SHUTDOWN_PHASES_RESERVE_MS),
  );
  return {
    shutdownTimeoutMs,
    turnFinishGraceMs: Math.max(0, shutdownTimeoutMs - SHUTDOWN_PHASES_RESERVE_MS - abortSettleMs),
    abortSettleMs,
    configWarning:
      seconds === parsed && seconds >= MIN_WORKER_STOP_GRACE_SECONDS
        ? null
        : `${WORKER_STOP_GRACE_ENV} should be whole seconds from ${MIN_WORKER_STOP_GRACE_SECONDS} to ${MAX_WORKER_STOP_GRACE_SECONDS}; got "${raw}", using ${seconds}`,
  };
}
