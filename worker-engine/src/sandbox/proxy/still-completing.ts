/**
 * The agent's site and project-file clients inside its machine stop waiting
 * after 60 s (`REQUEST_TIMEOUT_MS` in `tools/mcp-site-management-client.ts` and
 * `tools/mcp-project-files-client.ts`), but the worker keeps running the
 * operation. A slow publish therefore went live seconds after the agent was
 * told "The operation timed out.", and the agent published again. These routes
 * answer before that cutoff instead: the operation keeps running, and the
 * agent is told it is still completing and how to check before retrying.
 */
export const STILL_COMPLETING_AFTER_MS = 45_000;

/** Wire-visible `status` of a still-completing answer; the in-machine clients pass a 2xx body through as a result. */
export const STILL_COMPLETING_STATUS = "still_completing";

export type StillCompletingOutcome<T> = { done: true; value: T } | { done: false; startedAt: string };

/**
 * Wait for `work` until `afterMs`. A settle (or a throw) inside the window is
 * returned as usual; past it the caller answers "still completing" while the
 * work runs on, and `onLateSettle` receives its eventual outcome so a late
 * failure is still logged rather than lost as an unhandled rejection.
 */
export async function settleBeforeClientGivesUp<T>(
  work: Promise<T>,
  onLateSettle: (error: unknown | null) => void,
  afterMs: number = STILL_COMPLETING_AFTER_MS,
): Promise<StillCompletingOutcome<T>> {
  const startedAt = new Date().toISOString();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const window = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), Math.max(1, afterMs));
  });
  try {
    const first = await Promise.race([work.then((value) => ({ value })), window]);
    if (first !== "late") return { done: true, value: first.value };
  } finally {
    clearTimeout(timer);
  }
  work.then(
    () => onLateSettle(null),
    (error: unknown) => onLateSettle(error ?? new Error("operation failed")),
  );
  return { done: false, startedAt };
}

/** The 202 body an in-machine client relays to the agent as a non-error result. */
export function stillCompletingBody(action: string, startedAt: string, message: string) {
  return { status: STILL_COMPLETING_STATUS, action, started_at: startedAt, message };
}
