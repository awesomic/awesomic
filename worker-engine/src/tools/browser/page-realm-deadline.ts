/**
 * Host-realm deadline for one call into an artifact-controlled page.
 *
 * WHY this exists at all: `page.evaluate` carries no Playwright timeout. Every
 * other operation on the capture path inherits one — `page.goto` is given 15s,
 * `waitForLoadState` and `screenshot` take Playwright's 30s default — so an
 * evaluation is the only step that can wait without any bound. The page it runs
 * in is JavaScript the agent just generated: a main thread that stops yielding,
 * for any reason, leaves that evaluation pending forever. The MCP call then
 * never answers, the provider stream goes silent, and the turn is killed by the
 * worker's no-progress deadline — losing everything the turn had produced,
 * rather than losing one screenshot.
 *
 * This runner enforces a wall clock the page cannot reach, because it runs on
 * the host timer rather than in the page realm.
 *
 * On expiry page termination is REQUESTED, not merely abandoned. A wedged renderer
 * left alive only moves the wait to the next operation on the same page, which
 * is the failure this module exists to bound. Cleanup has its own host deadline:
 * Playwright's close RPC can itself stop answering when the renderer is wedged,
 * and a deadline that then waits forever for cleanup is not a deadline.
 */

/** Cleanup grace after a page-realm deadline or around a Playwright resource close. */
export const PLAYWRIGHT_CLEANUP_DEADLINE_MS = 5_000;

export type CleanupOutcome = "completed" | "failed" | "timed_out";

export interface PlaywrightContextCleanupOutcome {
  context: CleanupOutcome;
  browser: CleanupOutcome | null;
}

/**
 * Run best-effort Playwright cleanup without allowing its transport RPC to
 * become the next unbounded wait. Late rejection is always observed.
 */
export async function runCleanupWithDeadline(
  cleanup: () => Promise<unknown>,
  deadlineMs: number = PLAYWRIGHT_CLEANUP_DEADLINE_MS,
): Promise<CleanupOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = Promise.resolve()
    .then(cleanup)
    .then(() => "completed" as const)
    .catch(() => "failed" as const);
  try {
    return await Promise.race([
      attempt,
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => resolve("timed_out"), Math.max(1, deadlineMs));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bound context cleanup and invalidate its exact owning browser when the
 * context transport cannot be trusted. The identity-aware invalidation is
 * supplied by the shared browser holder, so a late cleanup cannot evict a
 * replacement launched by another capture.
 */
export async function cleanupPlaywrightContext(input: {
  closeContext: () => Promise<unknown>;
  invalidateBrowser: () => Promise<CleanupOutcome>;
  deadlineMs?: number;
}): Promise<PlaywrightContextCleanupOutcome> {
  const context = await runCleanupWithDeadline(input.closeContext, input.deadlineMs);
  return {
    context,
    browser: context === "completed" ? null : await input.invalidateBrowser(),
  };
}

/** Raised when a page-realm call outlived its host deadline and the page was terminated. */
export class PageRealmDeadlineError extends Error {
  readonly operation: string;
  readonly deadlineMs: number;

  constructor(operation: string, deadlineMs: number) {
    super(
      `${operation} exceeded its ${deadlineMs}ms host deadline; the page was terminated because it never yielded back to the host`,
    );
    this.name = "PageRealmDeadlineError";
    this.operation = operation;
    this.deadlineMs = deadlineMs;
  }
}

export interface PageRealmCallWithDeadline<T> {
  /** Human-readable name of the call, used in the error message. */
  operation: string;
  /** Starts the page-realm call. Invoked exactly once. */
  run: () => Promise<T>;
  /** Terminates the page so an expired call rejects instead of lingering. */
  terminate: () => Promise<unknown>;
  deadlineMs: number;
  /** Testable cleanup grace; production callers use the shared default. */
  cleanupDeadlineMs?: number;
}

/** Run one page-realm call under a deadline the page cannot influence. */
export async function runPageRealmCallWithDeadline<T>(input: PageRealmCallWithDeadline<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const evaluation = input.run();
  // The abandoned call rejects once the page goes away. Nothing awaits it after
  // a timeout, so absorb it here rather than surfacing an unhandled rejection
  // that would outlive this call.
  evaluation.catch(() => undefined);
  try {
    const outcome = await Promise.race([
      evaluation.then((value) => ({ kind: "completed" as const, value })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), input.deadlineMs);
      }),
    ]);
    if (outcome.kind === "completed") return outcome.value;
  } finally {
    clearTimeout(timer);
  }
  await runCleanupWithDeadline(input.terminate, input.cleanupDeadlineMs);
  throw new PageRealmDeadlineError(input.operation, input.deadlineMs);
}
