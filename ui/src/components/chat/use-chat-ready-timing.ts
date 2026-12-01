import { type RefObject, useEffect, useEffectEvent, useRef } from "react";
import { lastNavigationStartMs, recordClientSpan } from "../../lib/sentry";
import type { TaskConversationTaskState } from "../../stores/task-conversation-store";

/** Wire-visible: the Sentry `span.op` of the chat-open measurement. */
export const CHAT_READY_OP = "chat.ready";

const MESSAGE_COUNT_BUCKETS = [
  { below: 1, label: "0" },
  { below: 50, label: "1-49" },
  { below: 200, label: "50-199" },
  { below: 1000, label: "200-999" },
] as const;

/** Loaded rows in coarse buckets, so chat size groups the numbers without exploding cardinality. */
export function messageCountBucket(count: number): string {
  return MESSAGE_COUNT_BUCKETS.find((bucket) => count < bucket.below)?.label ?? "1000+";
}

/**
 * Where a chat open starts counting: at the page load or in-app navigation that
 * brought the chat (route chunk, data and first render included), or, when no
 * navigation is in flight, at the render that first showed the chat.
 */
export function chatReadyStart(
  navigationStartMs: number | null,
  firstRenderMs: number,
): { startMs: number; startedAt: "navigation" | "render" } {
  return navigationStartMs !== null && navigationStartMs <= firstRenderMs
    ? { startMs: navigationStartMs, startedAt: "navigation" }
    : { startMs: firstRenderMs, startedAt: "render" };
}

interface PendingChatReady {
  taskId: string;
  startMs: number;
  startedAt: "navigation" | "render";
  fromCache: boolean;
}

/** A navigation times at most one open: a second chat mounting later must not inherit it. */
let claimedNavigationStartMs: number | null = null;

function unclaimedNavigationStartMs(): number | null {
  const startMs = lastNavigationStartMs();
  if (startMs === null || startMs === claimedNavigationStartMs) return null;
  claimedNavigationStartMs = startMs;
  return startMs;
}

function documentVisible(): boolean {
  return globalThis.document?.visibilityState === "visible";
}

/**
 * Times a chat open: from the click (or page load) to the first paint of its
 * newest page of readable messages. One measurement per chat per view, and only
 * an open the user watched: a kept-alive tab coming back is a tab switch, and an
 * open that went to the background or behind a preview/comment mode is dropped.
 */
export function useChatReadyTiming(
  taskId: string,
  state: TaskConversationTaskState | null | undefined,
  turnRunning: boolean,
  scrollerRef: RefObject<HTMLElement | null>,
): void {
  const ready = state?.loadState === "ready" || state?.loadState === "refreshing";
  const pending = useRef<PendingChatReady | null>(null);
  const seenTaskId = useRef<string | null>(null);

  // Read during render, before this chat's transcript renders, so its render cost counts.
  // A discarded render leaves the earlier start in place, which is still this open.
  if (seenTaskId.current !== taskId) {
    seenTaskId.current = taskId;
    pending.current = documentVisible()
      ? { taskId, ...chatReadyStart(unclaimedNavigationStartMs(), performance.now()), fromCache: ready }
      : null;
  }

  const record = useEffectEvent((start: PendingChatReady, endMs: number) => {
    const shown = (scrollerRef.current?.getClientRects().length ?? 0) > 0;
    if (!documentVisible() || !shown) return;
    recordClientSpan(CHAT_READY_OP, start.startMs, endMs, {
      message_count_bucket: messageCountBucket(state?.items.length ?? 0),
      turn_running: turnRunning,
      from_cache: start.fromCache,
      started_at: start.startedAt,
    });
  });

  // A load or frame held back by a background tab would add the whole absence to the number.
  // So would a Studio tab switched away before the chat was ready: its hidden `Activity` runs this cleanup.
  useEffect(() => {
    const abandonWhenHidden = () => {
      if (!documentVisible()) pending.current = null;
    };
    document.addEventListener("visibilitychange", abandonWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", abandonWhenHidden);
      pending.current = null;
    };
  }, []);

  useEffect(() => {
    const start = pending.current;
    if (!ready || start?.taskId !== taskId) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    // The frame after this commit is the one that paints it; the task after that frame ends the paint.
    const frame = requestAnimationFrame(() => {
      timeout = setTimeout(() => {
        if (pending.current !== start) return;
        pending.current = null;
        record(start, performance.now());
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
    };
  }, [ready, taskId]);
}
