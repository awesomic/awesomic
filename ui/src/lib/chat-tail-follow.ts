import type { TurnWorkPreview } from "./turn-work-preview";

export const CHAT_TAIL_TOLERANCE_PX = 48;
export const CHAT_READING_ANCHOR_DATA_ATTRIBUTE = "data-chat-reading-anchor-id";
export const CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT = "chat:work-preview-layout-will-change";
const CHAT_ANCHOR_DRIFT_TOLERANCE_PX = 2;

interface ChatTailMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export interface ChatTailFollowState {
  sessionKey: string;
  semanticRevision: string | null;
  followsTail: boolean;
  pendingSemanticUpdates: number;
}

type ChatTailFollowAction =
  | { type: "reset_session"; sessionKey: string; revision: string | null }
  | { type: "scroll"; isWithinTail: boolean }
  | { type: "pause" }
  | { type: "semantic_revision"; revision: string | null }
  | { type: "back_to_live" };

export type ChatScrollCorrectionKind = "anchor" | "tail" | "semantic_tail" | "explicit_tail";

interface ChatScrollCorrectionSchedulerOptions {
  requestFrame: (callback: FrameRequestCallback) => number;
  cancelFrame: (frameId: number) => void;
  run: (kind: ChatScrollCorrectionKind) => void;
}

export interface ChatScrollCorrectionScheduler {
  request: (kind: ChatScrollCorrectionKind) => void;
  flush: (kind: ChatScrollCorrectionKind) => void;
  cancel: () => void;
}

export function createChatTailFollowState(sessionKey: string, semanticRevision: string | null): ChatTailFollowState {
  return {
    sessionKey,
    semanticRevision,
    followsTail: true,
    pendingSemanticUpdates: 0,
  };
}

export function chatTailFollowReducer(state: ChatTailFollowState, action: ChatTailFollowAction): ChatTailFollowState {
  switch (action.type) {
    case "reset_session":
      return createChatTailFollowState(action.sessionKey, action.revision);
    // Every scroll event lands here: an unchanged state stays the same object, so the chat page does not re-render.
    case "scroll":
      if (action.isWithinTail) {
        return state.followsTail && state.pendingSemanticUpdates === 0
          ? state
          : { ...state, followsTail: true, pendingSemanticUpdates: 0 };
      }
      return state.followsTail ? { ...state, followsTail: false } : state;
    case "pause":
      return state.followsTail ? { ...state, followsTail: false } : state;
    case "semantic_revision":
      if (action.revision === state.semanticRevision) return state;
      return {
        ...state,
        semanticRevision: action.revision,
        pendingSemanticUpdates: state.followsTail ? 0 : state.pendingSemanticUpdates + 1,
      };
    case "back_to_live":
      return state.followsTail && state.pendingSemanticUpdates === 0
        ? state
        : { ...state, followsTail: true, pendingSemanticUpdates: 0 };
  }
}

export function isWithinChatTail(metrics: ChatTailMetrics): boolean {
  return chatTailDistance(metrics) <= CHAT_TAIL_TOLERANCE_PX;
}

/** Below this the view is at the bottom: sub-pixel scroll positions on dense screens never read as short. */
export const CHAT_TAIL_SETTLED_PX = 1;
/** How long after a tail scroll a layout-driven scroll event is still treated as part of that scroll. */
export const CHAT_TAIL_SETTLE_WINDOW_MS = 600;
/** Consecutive re-pins a settle may spend before it gives up instead of fighting the browser. */
export const CHAT_TAIL_SETTLE_MAX_ATTEMPTS = 4;

export function chatTailDistance(metrics: ChatTailMetrics): number {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
}

/**
 * A tail scroll is only done when the view actually rests on the bottom. On a
 * phone it often does not: WebKit clamps a programmatic scroll against the
 * content size of its previous frame, a smooth scroll keeps the target it
 * started with while the sent message, the "Generating" strip, or a resized
 * prompt bar move the bottom, and a keyboard or toolbar changes the visible
 * height afterwards. Each leaves the reader a few lines above the latest
 * message, still "following" but with nothing left to trigger another scroll.
 * While the settle window is open and the reader has not touched the chat, a
 * short landing is pinned again — a bounded number of times, so it can never
 * fight the browser.
 */
export function shouldResettleChatTail(input: {
  followsTail: boolean;
  readerActive: boolean;
  distanceFromTail: number;
  now: number;
  settleUntil: number;
  attempts: number;
}): boolean {
  return (
    input.followsTail &&
    !input.readerActive &&
    input.now <= input.settleUntil &&
    input.attempts < CHAT_TAIL_SETTLE_MAX_ATTEMPTS &&
    input.distanceFromTail > CHAT_TAIL_SETTLED_PX
  );
}

/**
 * Moving toward the newest message is never the reader leaving it. A smooth
 * tail scroll still in flight when the transcript or viewport changes lands
 * short of the new bottom; those frames must not read as a choice to leave live.
 */
export function isApproachingChatTail(input: {
  followsTail: boolean;
  previousScrollTop: number;
  scrollTop: number;
}): boolean {
  return input.followsTail && input.scrollTop > input.previousScrollTop;
}

/**
 * A scroll revision represents only what the Work Preview can visibly commit.
 * Transport fragments that do not change selected narration therefore keep the
 * same revision and never inflate the reader's pending-update count.
 */
export function buildChatSemanticRevision(previews: readonly TurnWorkPreview[]): string | null {
  const preview = previews.at(-1);
  if (!preview) return null;
  return JSON.stringify([
    preview.id,
    preview.status,
    preview.narration?.text ?? "",
    preview.narration?.truncated ?? false,
    preview.summaryText,
    preview.evidenceRevision,
    preview.durationMs === null ? "live-duration" : `fixed-duration:${preview.durationMs}`,
  ]);
}

export function resolveAnchorScrollAdjustment(previousTop: number, currentTop: number): number {
  const drift = currentTop - previousTop;
  return Math.abs(drift) <= CHAT_ANCHOR_DRIFT_TOLERANCE_PX ? 0 : drift;
}

export function selectReadingCheckpointIndex(relativeTops: readonly number[], viewportHeight: number): number | null {
  if (relativeTops.length === 0 || viewportHeight <= 0) return null;
  let nearestIndex = 0;
  let nearestDistance = Math.abs(relativeTops[0] ?? Number.POSITIVE_INFINITY);
  for (let index = 1; index < relativeTops.length; index += 1) {
    const distance = Math.abs(relativeTops[index] ?? Number.POSITIVE_INFINITY);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestIndex = index;
    }
  }
  return nearestDistance <= viewportHeight / 4 ? nearestIndex : null;
}

export function resolveChatScrollBehavior(
  kind: ChatScrollCorrectionKind,
  prefersReducedMotion: boolean,
): ScrollBehavior {
  return (kind === "semantic_tail" || kind === "explicit_tail") && !prefersReducedMotion ? "smooth" : "auto";
}

export function resolveChatTailRecoveryCorrection(
  wasDisabled: boolean,
  disabled: boolean,
  followsTail: boolean,
): ChatScrollCorrectionKind | null {
  if (!wasDisabled || disabled) return null;
  return followsTail ? "tail" : "anchor";
}

export function dispatchChatWorkPreviewLayoutWillChange(source: HTMLElement): void {
  const EventConstructor = source.ownerDocument.defaultView?.Event ?? Event;
  source.dispatchEvent(new EventConstructor(CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT, { bubbles: true }));
}

/**
 * One scheduler is shared by semantic and ResizeObserver work. Requests made
 * before the frame runs collapse into a single correction; stronger intent
 * wins, so explicit and semantic intent cannot be overwritten by resize work.
 * `flush` runs the merged correction now instead: a ResizeObserver callback
 * fires after layout and before paint, so correcting there means the frame
 * never paints the displaced position.
 */
export function createChatScrollCorrectionScheduler({
  requestFrame,
  cancelFrame,
  run,
}: ChatScrollCorrectionSchedulerOptions): ChatScrollCorrectionScheduler {
  let frameId: number | null = null;
  let requestedKind: ChatScrollCorrectionKind | null = null;

  const request = (kind: ChatScrollCorrectionKind) => {
    requestedKind = higherPriorityCorrection(requestedKind, kind);
    if (frameId !== null) return;
    frameId = requestFrame(() => {
      frameId = null;
      const nextKind = requestedKind;
      requestedKind = null;
      if (nextKind) run(nextKind);
    });
  };

  const cancel = () => {
    if (frameId !== null) cancelFrame(frameId);
    frameId = null;
    requestedKind = null;
  };

  const flush = (kind: ChatScrollCorrectionKind) => {
    const nextKind = higherPriorityCorrection(requestedKind, kind);
    cancel();
    run(nextKind);
  };

  return { request, flush, cancel };
}

function higherPriorityCorrection(
  current: ChatScrollCorrectionKind | null,
  next: ChatScrollCorrectionKind,
): ChatScrollCorrectionKind {
  if (current === "explicit_tail" || next === "explicit_tail") return "explicit_tail";
  if (current === "semantic_tail" || next === "semantic_tail") return "semantic_tail";
  if (current === "tail" || next === "tail") return "tail";
  return "anchor";
}
