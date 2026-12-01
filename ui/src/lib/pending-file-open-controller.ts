import type { PreviewMissReason } from "./preview-miss-reason";
import type { WorkspaceFailureKind } from "./workspace-failure";

export interface PendingFileOpenRequest {
  sessionId: string;
  path: string;
  waitForReady: boolean;
  isKnownPath: boolean;
  probeCandidates?: readonly PendingFileOpenCandidate[];
  /**
   * A chat link: after every candidate misses, the project's file list may name
   * the file from another folder. A picked path (Files, a comment) opens only as named.
   */
  searchProject?: boolean;
  /** Folders the linking reply named; they break a tie between same-named project files. */
  replyFolders?: readonly string[];
}

export interface PendingFileOpenCandidate {
  path: string;
  isKnownPath: boolean;
}

export type PendingFileOpenControllerState =
  | { kind: "opening"; path: string }
  | { kind: "exhausted"; path: string; failure: WorkspaceFailureKind | null }
  | null;

/** One probe outcome: found, or missing with the server's reason when it named one. */
export type PendingFileOpenProbeResult = { exists: true } | { exists: false; reason: PreviewMissReason | null };

interface PendingFileOpenControllerDependencies {
  probe: (sessionId: string, path: string, signal: AbortSignal) => Promise<PendingFileOpenProbeResult>;
  isAuthorizationFailure: (error: unknown) => boolean;
  /** A denied read (403), so the failure is told apart from an expired session. */
  isAccessDenied?: (error: unknown) => boolean;
  onOpen: (request: PendingFileOpenRequest) => void;
  /**
   * A final miss. `reason` is the server's named miss state, or null when the
   * 404 carried none; the consumer owns the wording for both.
   */
  onNotFound: (path: string, reason: PreviewMissReason | null) => void;
  onUnavailable: (path: string) => void;
  /**
   * After every candidate of a chat-link click (`searchProject`) missed, the one
   * project file the link's path names from another folder, or null. Asked once per click.
   */
  findProjectPathEndingWith: (
    sessionId: string,
    path: string,
    replyFolders: readonly string[],
  ) => Promise<string | null>;
  onStateChange: (state: PendingFileOpenControllerState) => void;
  retryAtMs: readonly number[];
  now?: () => number;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface ActivePendingFileOpen {
  id: number;
  request: PendingFileOpenRequest;
  startedAt: number;
  nextRetryIndex: number;
  timer: ReturnType<typeof setTimeout> | null;
  controller: AbortController | null;
  inFlight: boolean;
  queued: boolean;
  candidates: readonly PendingFileOpenCandidate[];
  candidateIndex: number;
  searchedProject: boolean;
  /** The project search is running; its answer, not a probe's miss, settles the click. */
  searching: boolean;
}

export interface PendingFileOpenController {
  begin: (request: PendingFileOpenRequest) => void;
  signalReady: (sessionId: string, paths: readonly string[]) => void;
  cancel: (clearState?: boolean) => void;
}

/**
 * Bounded post-write file publication state machine. Project events and
 * file_write entries only trigger authorized probes; neither is treated as
 * proof that a workspace path exists.
 */
export function createPendingFileOpenController({
  probe,
  isAuthorizationFailure,
  isAccessDenied = () => false,
  onOpen,
  onNotFound,
  onUnavailable,
  findProjectPathEndingWith,
  onStateChange,
  retryAtMs,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: PendingFileOpenControllerDependencies): PendingFileOpenController {
  let requestId = 0;
  let active: ActivePendingFileOpen | null = null;

  const isCurrent = (candidate: ActivePendingFileOpen) => active === candidate && candidate.id === requestId;

  const cancel = (clearState: boolean = true) => {
    requestId += 1;
    if (active?.timer) clearTimer(active.timer);
    active?.controller?.abort();
    active = null;
    if (clearState) onStateChange(null);
  };

  const finishOpen = (candidate: ActivePendingFileOpen, resolved: PendingFileOpenCandidate) => {
    if (!isCurrent(candidate)) return;
    active = null;
    onStateChange(null);
    onOpen({ ...candidate.request, path: resolved.path, isKnownPath: resolved.isKnownPath });
  };

  const exhaust = (candidate: ActivePendingFileOpen, failure: WorkspaceFailureKind | null = null) => {
    if (!isCurrent(candidate)) return;
    active = null;
    // The link the user clicked renders this state, so it names that path,
    // not the fallback candidate probed last (`images/flyer.jpg` for `flyer.jpg`).
    onStateChange({ kind: "exhausted", path: candidate.request.path, failure });
  };

  const scheduleNext = (candidate: ActivePendingFileOpen) => {
    if (!isCurrent(candidate)) return;
    const targetMs = retryAtMs[candidate.nextRetryIndex];
    if (targetMs === undefined) {
      exhaust(candidate);
      return;
    }
    candidate.nextRetryIndex += 1;
    const delay = Math.max(0, targetMs - (now() - candidate.startedAt));
    candidate.timer = setTimer(() => {
      candidate.timer = null;
      candidate.candidateIndex = 0;
      attempt(candidate);
    }, delay);
  };

  /** The project's one file at the link's path from another folder; null when there is none new. */
  const searchProject = async (candidate: ActivePendingFileOpen): Promise<PendingFileOpenCandidate | null> => {
    const found = await findProjectPathEndingWith(
      candidate.request.sessionId,
      candidate.request.path,
      candidate.request.replyFolders ?? [],
    ).catch((error: unknown) => {
      // The file list is a hint: without it the click ends in the miss toast,
      // but a broken list contract must stay visible to diagnosis.
      console.warn("Couldn't search the project's files for a chat link", error);
      return null;
    });
    if (!found || candidate.candidates.some((probeCandidate) => probeCandidate.path === found)) return null;
    return { path: found, isKnownPath: false };
  };

  const attempt = (candidate: ActivePendingFileOpen) => {
    if (!isCurrent(candidate)) return;
    if (candidate.inFlight) {
      candidate.queued = true;
      return;
    }
    if (candidate.timer) {
      clearTimer(candidate.timer);
      candidate.timer = null;
    }

    candidate.inFlight = true;
    const controller = new AbortController();
    candidate.controller = controller;
    const currentCandidate = candidate.candidates[candidate.candidateIndex];
    if (!currentCandidate) {
      exhaust(candidate);
      return;
    }

    void probe(candidate.request.sessionId, currentCandidate.path, controller.signal)
      .then((result) => {
        if (!isCurrent(candidate)) return;
        if (result.exists) {
          finishOpen(candidate, currentCandidate);
          return;
        }
        if (candidate.candidateIndex + 1 < candidate.candidates.length) {
          candidate.candidateIndex += 1;
          candidate.queued = true;
          return;
        }
        if (!candidate.request.waitForReady) {
          // Once per click, the project's file list may name the file the link
          // meant from another folder; a miss there is the final miss.
          if (candidate.searching) return;
          if (candidate.request.searchProject && !candidate.searchedProject) {
            candidate.searchedProject = true;
            candidate.searching = true;
            void searchProject(candidate).then((found) => {
              if (!isCurrent(candidate)) return;
              candidate.searching = false;
              if (!found) {
                onNotFound(currentCandidate.path, result.reason);
                exhaust(candidate, "not_found");
                return;
              }
              candidate.candidates = [...candidate.candidates, found];
              candidate.candidateIndex = candidate.candidates.length - 1;
              attempt(candidate);
            });
            return;
          }
          onNotFound(currentCandidate.path, result.reason);
          // The link says so where the link is: a toast is not something a
          // phone user sees.
          exhaust(candidate, "not_found");
          return;
        }
        // A publication wait keeps retrying, so this miss is not final and its
        // reason is not reported: the file may still appear. Running out of
        // retries lands in `exhaust`, whose UI is the pending-open state rather
        // than a toast.
        onStateChange({ kind: "opening", path: currentCandidate.path });
        scheduleNext(candidate);
      })
      .catch((error: unknown) => {
        if (!isCurrent(candidate) || controller.signal.aborted) return;
        // A thrown response is not evidence that another path is authorized.
        // Authorization failures and ordinary clicks stop immediately. A
        // publication wait may retry, but only from the exact path.
        if (!candidate.request.waitForReady || isAuthorizationFailure(error)) {
          onUnavailable(currentCandidate.path);
          exhaust(
            candidate,
            isAccessDenied(error) ? "forbidden" : isAuthorizationFailure(error) ? "unauthorized" : "unavailable",
          );
          return;
        }
        candidate.candidateIndex = 0;
        onStateChange({ kind: "opening", path: candidate.candidates[0]?.path ?? candidate.request.path });
        scheduleNext(candidate);
      })
      .finally(() => {
        if (!isCurrent(candidate)) return;
        candidate.inFlight = false;
        candidate.controller = null;
        if (candidate.queued) {
          candidate.queued = false;
          attempt(candidate);
        }
      });
  };

  const begin = (request: PendingFileOpenRequest) => {
    cancel();
    const candidates = request.probeCandidates?.length
      ? request.probeCandidates
      : [{ path: request.path, isKnownPath: request.isKnownPath }];
    const candidate: ActivePendingFileOpen = {
      id: ++requestId,
      request,
      startedAt: now(),
      nextRetryIndex: 1,
      timer: null,
      controller: null,
      inFlight: false,
      queued: false,
      candidates,
      candidateIndex: 0,
      searchedProject: false,
      searching: false,
    };
    active = candidate;
    if (request.waitForReady) {
      onStateChange({ kind: "opening", path: request.path });
    }
    attempt(candidate);
  };

  const signalReady = (sessionId: string, paths: readonly string[]) => {
    const candidate = active;
    if (!candidate || candidate.request.sessionId !== sessionId) {
      return;
    }
    const readyIndex = candidate.candidates.findIndex((probeCandidate) => paths.includes(probeCandidate.path));
    if (readyIndex === -1) return;
    candidate.candidateIndex = readyIndex;
    attempt(candidate);
  };

  return { begin, signalReady, cancel };
}
