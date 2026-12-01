import type { WorkspaceFailureKind } from "./workspace-failure";

export const IMAGE_PUBLICATION_NOT_FOUND_AT_MS = [0, 1000, 3000, 7000, 12000] as const;
export const IMAGE_PUBLICATION_TRANSIENT_BACKOFF_MS = [1000, 2000, 4000, 8000, 12000] as const;

/**
 * The wall clock one publication may spend before it gives up, measured from
 * `begin()`.
 *
 * Both ladders end on their own — the 404 slots after 12 s, the transient
 * backoff never — so the budget is the guarantee that a publication always
 * ends. An attempt that would land past the deadline is never scheduled, and a
 * probe still in flight when the deadline arrives is aborted: a deadline that
 * only governed the schedule could not end a publication whose request is
 * stuck.
 *
 * Only a new publication (`begin()`) starts a new budget. A ready hint revives
 * the publication without extending it; a hint after the budget is spent
 * starts a new one.
 */
export const IMAGE_PUBLICATION_BUDGET_MS = 30_000;

export type WorkspaceImageProbeResult =
  | "ready"
  | "not_found"
  | "transient"
  | "unavailable"
  | "unauthorized"
  | "forbidden";
export type WorkspaceImagePublicationPhase = "probing" | "waiting" | "ready" | "exhausted" | "unauthorized";

interface WorkspaceImagePublicationControllerDependencies {
  probe: (signal: AbortSignal) => Promise<WorkspaceImageProbeResult>;
  /** The phase, plus the reason the publication gave up when it gave up. */
  onPhaseChange: (phase: WorkspaceImagePublicationPhase, failure?: WorkspaceFailureKind) => void;
  onReady: () => void;
  now?: () => number;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface WorkspaceImagePublicationController {
  begin: () => void;
  signalReady: () => void;
  cancel: () => void;
}

/**
 * Reconciles an image URL with its authorized workspace read. A project event
 * is only a retry hint: the probe must still succeed before a new image request
 * is issued.
 *
 * The publication is bounded: it ends within {@link IMAGE_PUBLICATION_BUDGET_MS}
 * and says why it ended.
 */
export function createWorkspaceImagePublicationController({
  probe,
  onPhaseChange,
  onReady,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: WorkspaceImagePublicationControllerDependencies): WorkspaceImagePublicationController {
  let generation = 0;
  let started = false;
  let authorizationFailed = false;
  let inFlight = false;
  let queued = false;
  let notFoundIndex = 0;
  let transientIndex = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;
  /** The instant the current publication runs out. Set once per publication. */
  let deadlineAt = 0;

  const clearRetryTimer = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };

  const clearDeadlineTimer = () => {
    if (deadlineTimer) clearTimer(deadlineTimer);
    deadlineTimer = null;
  };

  const clearPending = () => {
    clearRetryTimer();
    clearDeadlineTimer();
    abortController?.abort();
    abortController = null;
  };

  const cancel = () => {
    generation += 1;
    clearPending();
    started = false;
    inFlight = false;
    queued = false;
  };

  /** Give up. The reason travels with the phase. */
  const exhaust = (failure: WorkspaceFailureKind) => {
    started = false;
    clearRetryTimer();
    clearDeadlineTimer();
    onPhaseChange("exhausted", failure);
  };

  /**
   * Arm the budget for the current publication. `deadlineAt` never moves, so a
   * revived publication cannot buy more time than the one it started with.
   */
  const armDeadline = () => {
    clearDeadlineTimer();
    const remaining = deadlineAt - now();
    if (remaining <= 0) return;
    deadlineTimer = setTimer(() => {
      deadlineTimer = null;
      // The budget covers the whole publication, so it stays armed after a
      // successful probe: the bytes still have to arrive.
      abortController?.abort();
      abortController = null;
      exhaust("transient");
    }, remaining);
  };

  /**
   * Schedule the next attempt, unless it would land past the deadline. The
   * ladders hold relative deltas, so the comparison is against the absolute
   * deadline: an interleaved run of outcomes cannot outlive the budget.
   */
  const scheduleAttempt = (delay: number, failure: WorkspaceFailureKind) => {
    if (now() + delay > deadlineAt) {
      exhaust(failure);
      return;
    }
    clearRetryTimer();
    timer = setTimer(() => {
      timer = null;
      attempt();
    }, delay);
  };

  const attempt = () => {
    if (!started || authorizationFailed) return;
    if (inFlight) {
      queued = true;
      return;
    }
    clearRetryTimer();
    inFlight = true;
    onPhaseChange("probing");
    const attemptGeneration = generation;
    const controller = new AbortController();
    abortController = controller;

    void probe(controller.signal)
      // A probe that rejects (network error, abort) is an ordinary transient
      // outcome: the schedule decides what happens next, and the rejection
      // never reaches the console as an unhandled one.
      .catch(() => "transient" as const)
      .then((result) => {
        if (attemptGeneration !== generation || controller.signal.aborted) return;
        if (result === "ready") {
          started = false;
          onPhaseChange("ready");
          onReady();
          return;
        }
        if (result === "unauthorized") {
          authorizationFailed = true;
          started = false;
          clearDeadlineTimer();
          onPhaseChange("unauthorized", "unauthorized");
          return;
        }
        if (result === "forbidden") {
          // A denied read is an access decision, not a missing file: another
          // attempt would be denied the same way, so the publication ends.
          exhaust("forbidden");
          return;
        }
        if (result === "unavailable") {
          exhaust("unavailable");
          return;
        }
        onPhaseChange("waiting");
        if (result === "not_found") {
          const currentAt = IMAGE_PUBLICATION_NOT_FOUND_AT_MS[notFoundIndex];
          const nextAt = IMAGE_PUBLICATION_NOT_FOUND_AT_MS[notFoundIndex + 1];
          if (currentAt === undefined || nextAt === undefined) {
            exhaust("not_found");
            return;
          }
          notFoundIndex += 1;
          scheduleAttempt(nextAt - currentAt, "not_found");
          return;
        }
        const delay =
          IMAGE_PUBLICATION_TRANSIENT_BACKOFF_MS[
            Math.min(transientIndex, IMAGE_PUBLICATION_TRANSIENT_BACKOFF_MS.length - 1)
          ];
        transientIndex += 1;
        scheduleAttempt(delay ?? IMAGE_PUBLICATION_TRANSIENT_BACKOFF_MS.at(-1) ?? 12000, "transient");
      })
      .finally(() => {
        if (attemptGeneration !== generation) return;
        inFlight = false;
        abortController = null;
        if (queued) {
          queued = false;
          attempt();
        }
      });
  };

  const begin = () => {
    generation += 1;
    clearPending();
    started = true;
    authorizationFailed = false;
    inFlight = false;
    queued = false;
    notFoundIndex = 0;
    transientIndex = 0;
    deadlineAt = now() + IMAGE_PUBLICATION_BUDGET_MS;
    armDeadline();
    attempt();
  };

  /**
   * A project event says the file may exist now. It is a hint: the probe must
   * still succeed. Within the budget the hint revives the publication without
   * extending it. After it, the hint starts a new bounded publication: a file
   * can reach Files long after the person's image gave up waiting for it.
   */
  const signalReady = () => {
    if (authorizationFailed) return;
    // Nothing to revive before the first publication: a lazy image starts its own.
    if (deadlineAt === 0) return;
    if (now() >= deadlineAt) {
      begin();
      return;
    }
    if (!started) {
      started = true;
      notFoundIndex = 0;
      transientIndex = 0;
    }
    clearRetryTimer();
    armDeadline();
    attempt();
  };

  return { begin, signalReady, cancel };
}
