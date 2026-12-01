import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Comment } from "@/api/types";
import { commentVisibleOnVersion } from "@/components/task/session-version-picker-helpers";
import { commentMatchesOverlayTarget } from "@/lib/presentation-canvas-helpers";
import {
  anchoredPinPx,
  contentPercentToPx,
  isPinWithinViewport,
  isPreviewAnchorsMessage,
  isPreviewHitMessage,
  isPreviewScrolledMessage,
  PREVIEW_HITTEST_MESSAGE,
  PREVIEW_SCROLL_MESSAGE,
  PREVIEW_SCROLL_TO_MESSAGE,
  PREVIEW_TRACK_MESSAGE,
  type PreviewAnchorRect,
  type PreviewScrollState,
  screenToContentPercent,
} from "@/lib/preview-comment-anchor";
import { useAuthStore } from "@/stores/auth-store";
import { useCommentStore } from "@/stores/comment-store";
import { usePreviewStore } from "@/stores/preview-store";
import { uuid } from "@/utils/uuid";
import { CommentPin } from "./CommentPin";
import { CommentPopover } from "./CommentPopover";
import { useCommentThreadActions } from "./use-comment-thread-actions";

const EMPTY: Comment[] = [];

interface PendingComment {
  x: number;
  y: number;
  nodeId: string | null;
  /** Element anchor captured from the iframe hit-test (upgrades the content-%
      coords when the runtime answers). Kept separate so the new-comment popover
      still positions by the click's content-% while it's open. */
  anchor?: { selector: string; offsetX: number; offsetY: number };
}

/**
 * Persisted coordinate fields for a new comment. When an element anchor was
 * captured, store the selector as `nodeId` and the click's intra-element offset
 * (0..100) as x/y; otherwise keep the content-% coords. The render path branches
 * on `nodeId` to pick element-anchored vs coordinate-% positioning.
 */
function persistedAnchorFields(p: PendingComment): { nodeId?: string; x: number; y: number } {
  if (p.anchor) {
    return { nodeId: p.anchor.selector, x: p.anchor.offsetX * 100, y: p.anchor.offsetY * 100 };
  }
  return { x: p.x, y: p.y };
}

interface CommentOverlayProps {
  runId?: string;
  taskId?: string;
  iframeRef?: React.RefObject<HTMLIFrameElement | null>;
  /** When false, pins are visible but click-to-create is disabled. */
  interactive?: boolean;
  /**
   * The artifact the user is looking at when they draw a comment. Persisted
   * on the comment so a later revision targets this exact variant even if
   * task.artifactRunId / task.artifactPhase drift afterwards.
   */
  targetArtifactRunId?: string | null;
  targetArtifactPhase?: string | null;
  targetPath?: string | null;
  /**
   * Generation number the user is viewing. New pins are stamped with it and
   * only same-generation comments render, so a new version never inherits an
   * older one's pins. Defaults to 1 (single-version / legacy surfaces).
   */
  artifactVersion?: number;
  /**
   * Scale factor applied to the iframe by a CSS transform. Used to map screen
   * clicks back to iframe CSS pixels. Defaults to the canvas-zoom store value
   * for surfaces (ArtifactCanvas) that pan/zoom rather than scale-to-fit.
   */
  zoom?: number;
  /** False for a project viewer: they can leave comments but not send them to the agent. */
  canSendToChat: boolean;
  /**
   * Keep comment mode active after "Send to chat" instead of exiting. Used by
   * the fullscreen preview, where there's no composer to fall back to and the
   * user wants to keep leaving comments; the staged chips surface in the chat
   * once they close fullscreen.
   */
  keepModeOnSendToChat?: boolean;
}

export const CommentOverlay = memo(function CommentOverlay({
  runId,
  taskId,
  iframeRef,
  interactive = true,
  targetArtifactRunId = null,
  targetArtifactPhase = null,
  targetPath = null,
  artifactVersion = 1,
  zoom,
  canSendToChat,
  keepModeOnSendToChat = false,
}: CommentOverlayProps) {
  const commentThreadId = taskId ?? runId ?? "";
  const containerRef = useRef<HTMLDivElement>(null);
  const newAnchorRef = useRef<HTMLDivElement>(null);
  const existingAnchorRef = useRef<HTMLDivElement>(null);
  const lastScrolledTickRef = useRef<number>(-1);
  const comments = useCommentStore((s) => s.comments[commentThreadId] ?? EMPTY);
  const commentFilter = useCommentStore((s) => s.commentFilter);
  const selectedCommentId = useCommentStore((s) => s.selectedCommentId);
  const focusedCommentId = useCommentStore((s) => s.focusedCommentId);
  const selectComment = useCommentStore((s) => s.selectComment);
  const focusComment = useCommentStore((s) => s.focusComment);
  const focusTick = useCommentStore((s) => s.focusTick);
  const fetchComments = useCommentStore((s) => s.fetchComments);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const currentUser = useAuthStore((s) => s.user);
  const viewport = usePreviewStore((s) => s.viewport);

  useEffect(() => {
    if (!commentThreadId) return;
    void fetchComments(commentThreadId).catch((err) => {
      console.error("Comment load failed", err);
    });
  }, [commentThreadId, fetchComments]);

  // Show only pins scoped to the current viewport + artifact target.
  const visibleComments = useMemo(
    () =>
      comments.filter(
        (c) =>
          commentVisibleOnVersion(c, artifactVersion) &&
          commentMatchesOverlayTarget(c, viewport, targetArtifactRunId, targetArtifactPhase, targetPath),
      ),
    [comments, viewport, targetArtifactRunId, targetArtifactPhase, targetPath, artifactVersion],
  );

  // Only root comments get a pin on the artboard; replies (parentCommentId set)
  // live inside their parent's thread, never as their own pin.
  // Pins mirror the panel's filter: open view shows unresolved pins, resolved
  // view shows resolved ones (so a resolved pin is still clickable to reopen).
  const rootPins = useMemo(
    () =>
      visibleComments.filter(
        (c) =>
          c.parentCommentId == null &&
          c.x != null &&
          c.y != null &&
          (commentFilter === "resolved" ? c.status === "resolved" : c.status !== "resolved"),
      ),
    [visibleComments, commentFilter],
  );

  const [pending, setPending] = useState<PendingComment | null>(null);

  // Live document-space rects of element-anchored pins, reported by the iframe
  // runtime on scroll/resize — keyed by comment id. Lets a pin track its element
  // through reflow instead of drifting with a fixed coordinate-%.
  const [anchorRects, setAnchorRects] = useState<Map<string, PreviewAnchorRect>>(new Map());
  // Correlates the latest hit-test request to its pending pin so a stale reply
  // (rapid re-clicks) doesn't upgrade the wrong pin.
  const pendingHitReqRef = useRef<string | null>(null);

  // Live scroll position + content size reported by the injected preview
  // runtime. The iframe is opaque cross-origin, so this postMessage report is
  // the only way to know how far the document has scrolled. Null until the
  // first report (fixed-artboard surfaces with no iframeRef never get one and
  // keep the legacy percent-of-overlay positioning).
  const [scroll, setScroll] = useState<PreviewScrollState | null>(null);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = iframeRef?.current?.contentWindow;
      if (!win || e.source !== win) return;
      if (isPreviewScrolledMessage(e.data)) {
        const { scrollTop, scrollLeft, scrollWidth, scrollHeight, clientWidth, clientHeight } = e.data;
        setScroll({ scrollTop, scrollLeft, scrollWidth, scrollHeight, clientWidth, clientHeight });
        return;
      }
      if (isPreviewAnchorsMessage(e.data)) {
        setAnchorRects(new Map(e.data.anchors.map((a) => [a.id, a])));
        return;
      }
      if (isPreviewHitMessage(e.data) && e.data.requestId === pendingHitReqRef.current) {
        const { selector, offsetX, offsetY } = e.data;
        setPending((p) => (p ? { ...p, anchor: { selector, offsetX, offsetY } } : p));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframeRef]);

  // Translate a stored content-space comment into a rendered position. With a
  // scroll report, coordinates are a percentage of the document's scroll extent
  // and are translated by the live scroll offset so the pin tracks its content;
  // without one, they remain a percentage of the visible overlay (fixed
  // artboard / canvas).
  const renderPos = useCallback(
    (x: number, y: number): { left: string; top: string; visible: boolean } => {
      if (!scroll) return { left: `${x}%`, top: `${y}%`, visible: true };
      const left = contentPercentToPx(x, scroll.scrollWidth, scroll.scrollLeft);
      const top = contentPercentToPx(y, scroll.scrollHeight, scroll.scrollTop);
      return {
        left: `${left}px`,
        top: `${top}px`,
        visible: isPinWithinViewport(left, top, scroll.clientWidth, scroll.clientHeight),
      };
    },
    [scroll],
  );

  // Position a persisted comment's pin: element-anchored when it carries a
  // selector (nodeId) and the runtime has reported its rect; otherwise the
  // coordinate-% fallback (legacy comments, fixed artboards, no runtime yet).
  const pinRenderPos = useCallback(
    (comment: Comment): { left: string; top: string; visible: boolean } => {
      if (comment.nodeId && scroll) {
        const px = anchoredPinPx(
          anchorRects.get(comment.id),
          comment.x ?? 0,
          comment.y ?? 0,
          scroll.scrollLeft,
          scroll.scrollTop,
        );
        if (px) {
          return {
            left: `${px.left}px`,
            top: `${px.top}px`,
            visible: isPinWithinViewport(px.left, px.top, scroll.clientWidth, scroll.clientHeight),
          };
        }
      }
      return renderPos(comment.x ?? 0, comment.y ?? 0);
    },
    [renderPos, scroll, anchorRects],
  );

  // Tell the iframe runtime which element-anchored pins to track, so it reports
  // their live rects on scroll/resize. Re-posts whenever the visible anchored
  // set changes; a no-op (and harmless) on surfaces without the runtime.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rootPins identity drives the re-post
  useEffect(() => {
    const win = iframeRef?.current?.contentWindow;
    if (!win) return;
    const anchors = rootPins.filter((c) => c.nodeId).map((c) => ({ id: c.id, selector: c.nodeId as string }));
    // Sandboxed opaque-origin preview iframe (allow-scripts): "*" is the only usable target; payload is non-sensitive UI coords.
    // nosemgrep
    win.postMessage({ type: PREVIEW_TRACK_MESSAGE, anchors }, "*");
  }, [rootPins, iframeRef]);

  // Drop the pending pin when comment mode turns off so re-entering the mode
  // doesn't surface a stale popover at the previous click position.
  useEffect(() => {
    if (!interactive) setPending(null);
  }, [interactive]);

  // While interactive, this overlay sits above the iframe and swallows the wheel
  // (the preview can't scroll). The iframe is cross-origin/sandboxed so we can't
  // scroll it directly — relay wheel deltas via postMessage to the injected
  // scroll-relay script. Divide by the scale so the visible scroll feels natural.
  useEffect(() => {
    if (!interactive) return;
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const win = iframeRef?.current?.contentWindow;
      if (!win) return;
      e.preventDefault();
      const factor = (zoom ?? usePreviewStore.getState().zoom) || 1;
      // Normalise wheel deltas to pixels — a mouse wheel reports lines
      // (deltaMode 1), which would otherwise scroll only a few pixels per notch.
      let deltaX = e.deltaX;
      let deltaY = e.deltaY;
      if (e.deltaMode === 1) {
        deltaX *= 16;
        deltaY *= 16;
      } else if (e.deltaMode === 2) {
        const page = el.clientHeight || 800;
        deltaX *= page;
        deltaY *= page;
      }
      // Target is a sandboxed (opaque-origin) srcDoc preview, so no concrete
      // origin can be named; payload is non-sensitive scroll deltas, so "*" is fine.
      // nosemgrep
      win.postMessage({ type: PREVIEW_SCROLL_MESSAGE, deltaX: deltaX / factor, deltaY: deltaY / factor }, "*");
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [interactive, iframeRef, zoom]);

  // Only show popover for selected comment if it belongs to the current viewport
  const selectedComment = selectedCommentId ? (visibleComments.find((c) => c.id === selectedCommentId) ?? null) : null;

  // When the Comments panel or a composer chip focuses a thread, scroll the
  // preview so its pin comes into view. Keyed on `focusTick` (bumped on every
  // focusComment call) so a repeat request — clicking a chip whose comment is
  // already focused — re-scrolls, while unrelated re-renders (scroll/anchor
  // reports) don't fight the user's own scrolling. No-op without a scroll report
  // (fixed artboard / harness).
  const focusedComment = focusedCommentId ? (visibleComments.find((c) => c.id === focusedCommentId) ?? null) : null;
  useEffect(() => {
    const id = focusedComment?.id ?? null;
    if (id == null) return;
    if (lastScrolledTickRef.current === focusTick) return;
    if (!scroll || focusedComment?.x == null || focusedComment?.y == null) return;
    const win = iframeRef?.current?.contentWindow;
    if (!win) return;
    // Element-anchored: derive the target from the element's reported rect.
    // Coordinate-%: from the stored document fraction. Wait (no ref set) if an
    // anchored pin's rect hasn't been reported yet, so a later report retries.
    let left: number;
    let top: number;
    if (focusedComment.nodeId) {
      const px = anchoredPinPx(
        anchorRects.get(id),
        focusedComment.x,
        focusedComment.y,
        scroll.scrollLeft,
        scroll.scrollTop,
      );
      if (!px) return;
      left = px.left;
      top = px.top;
    } else {
      left = contentPercentToPx(focusedComment.x, scroll.scrollWidth, scroll.scrollLeft);
      top = contentPercentToPx(focusedComment.y, scroll.scrollHeight, scroll.scrollTop);
    }
    lastScrolledTickRef.current = focusTick;
    if (isPinWithinViewport(left, top, scroll.clientWidth, scroll.clientHeight)) return;
    // Target = pin's absolute content position, biased to the upper third.
    // nosemgrep
    win.postMessage(
      {
        type: PREVIEW_SCROLL_TO_MESSAGE,
        top: Math.max(0, scroll.scrollTop + top - scroll.clientHeight / 3),
        left: Math.max(0, scroll.scrollLeft + left - scroll.clientWidth / 2),
        behavior: "smooth",
      },
      "*",
    );
  }, [focusedComment, scroll, iframeRef, anchorRects, focusTick]);

  // Two-step Escape: the first Escape closes whatever is open (a popover via
  // Radix, a dropdown, or clears the edit/reply field). A second Escape — when
  // nothing is open and no field is focused — exits comment mode entirely.
  useEffect(() => {
    if (!interactive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (selectedCommentId || pending) return; // a comment popover is open — it handles Escape
      const el = document.activeElement;
      if (el instanceof HTMLElement && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) return;
      if (document.querySelector('[role="menu"]')) return; // a dropdown is open — let it close first
      setCommentMode(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [interactive, selectedCommentId, pending, setCommentMode]);

  const handleOverlayClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      // Ignore the two clicks that compose a double-click — double-click on a
      // text node is the text-edit affordance and should not also drop a pin.
      if (e.detail !== 1) return;
      const container = containerRef.current;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      const effectiveZoom = (zoom ?? usePreviewStore.getState().zoom) || 1;
      // With a scroll report, store the click as a percentage of the document's
      // scroll extent (content-space) so the pin sticks to its content; without
      // one, fall back to a percentage of the visible overlay (scale-independent).
      const x = scroll
        ? screenToContentPercent(e.clientX, rect.left, effectiveZoom, scroll.scrollLeft, scroll.scrollWidth)
        : ((e.clientX - rect.left) / rect.width) * 100;
      const y = scroll
        ? screenToContentPercent(e.clientY, rect.top, effectiveZoom, scroll.scrollTop, scroll.scrollHeight)
        : ((e.clientY - rect.top) / rect.height) * 100;

      // Clear any selection and show the new-comment popover at the click's
      // content-% immediately. In parallel, ask the iframe runtime to hit-test
      // the point to a stable element selector; when it answers we upgrade the
      // pending pin to an element anchor (non-blocking — harmless if it never
      // replies, e.g. a fixed artboard with no runtime).
      selectComment(null);
      setPending({ x, y, nodeId: null });
      const win = iframeRef?.current?.contentWindow;
      if (win) {
        const requestId = uuid();
        pendingHitReqRef.current = requestId;
        // iframe viewport coords = screen offset over the overlay, un-zoomed.
        // nosemgrep
        win.postMessage(
          {
            type: PREVIEW_HITTEST_MESSAGE,
            requestId,
            x: (e.clientX - rect.left) / effectiveZoom,
            y: (e.clientY - rect.top) / effectiveZoom,
          },
          "*",
        );
      } else {
        pendingHitReqRef.current = null;
      }
    },
    [iframeRef, selectComment, zoom, scroll],
  );

  const actions = useCommentThreadActions({
    threadId: commentThreadId,
    viewport,
    artifactVersion,
    targetPath,
    targetArtifactRunId,
    targetArtifactPhase,
    keepModeOnSendToChat,
  });

  const handleNewSubmit = useCallback(
    async (text: string) => {
      if (!pending) return;
      await actions.create(persistedAnchorFields(pending), text);
      setPending(null);
    },
    [pending, actions],
  );

  const handleSendNewToChat = useCallback(
    async (text: string) => {
      if (!pending) return;
      await actions.sendNewToChat(persistedAnchorFields(pending), text);
      setPending(null);
    },
    [pending, actions],
  );

  const handleClosePopover = useCallback(() => {
    setPending(null);
    selectComment(null);
  }, [selectComment]);
  const hasContainer = containerRef.current !== null;

  return (
    <div
      ref={containerRef}
      data-comment-overlay="true"
      className={`absolute inset-0 ${interactive ? "z-10 cursor-crosshair" : "z-[5] pointer-events-none"}`}
      onClick={interactive ? handleOverlayClick : undefined}
    >
      {/* Comment pins — roots only (replies live inside the thread). Only shown
          in comment mode, so turning it off clears the number badges. */}
      {interactive &&
        rootPins.map((comment, i) => {
          if (comment.x == null || comment.y == null) return null;
          const pos = pinRenderPos(comment);
          if (!pos.visible) return null;
          return (
            <CommentPin
              key={comment.id}
              index={i}
              left={pos.left}
              top={pos.top}
              status={comment.status}
              isSelected={comment.id === selectedCommentId || comment.id === focusedCommentId}
              onClick={() => {
                const nextId = comment.id === selectedCommentId ? null : comment.id;
                selectComment(nextId);
                setPending(null);
              }}
            />
          );
        })}

      {/* Chat-zone locate pin: clicking a composer chip focuses its comment, so
          its numbered pin shows on the preview (scrolled into view by the effect
          above) even with comment mode off. Clicking the pin enters comment mode
          focused on the same comment. */}
      {!interactive &&
        focusedComment?.x != null &&
        focusedComment?.y != null &&
        (() => {
          const pos = pinRenderPos(focusedComment);
          if (!pos.visible) return null;
          const id = focusedComment.id;
          const idx = rootPins.findIndex((c) => c.id === id);
          return (
            <CommentPin
              index={idx >= 0 ? idx : 0}
              left={pos.left}
              top={pos.top}
              status={focusedComment.status}
              isSelected
              onClick={() => {
                setCommentMode(true, taskId);
                focusComment(id);
              }}
            />
          );
        })()}

      {/* New comment: invisible anchor at the pin location → popover reads its
          screen rect and portals out of the artboard's overflow:hidden frame. */}
      {interactive && pending && hasContainer && (
        <>
          <div
            ref={newAnchorRef}
            aria-hidden="true"
            className="absolute pointer-events-none"
            style={(() => {
              const p = renderPos(pending.x, pending.y);
              return { left: p.left, top: p.top, width: 0, height: 0 };
            })()}
          />
          <CommentPopover
            mode="new"
            anchorRef={newAnchorRef}
            nodeId={pending.nodeId}
            viewport={viewport}
            onSubmit={handleNewSubmit}
            {...(canSendToChat ? { onSendToChat: handleSendNewToChat } : {})}
            onClose={handleClosePopover}
          />
        </>
      )}

      {/* Selected existing comment popover */}
      {interactive &&
        selectedComment &&
        selectedComment.x != null &&
        selectedComment.y != null &&
        hasContainer &&
        !pending && (
          <>
            <div
              ref={existingAnchorRef}
              aria-hidden="true"
              className="absolute pointer-events-none"
              style={(() => {
                const p = pinRenderPos(selectedComment);
                return { left: p.left, top: p.top, width: 0, height: 0 };
              })()}
            />
            <CommentPopover
              mode="existing"
              comment={selectedComment}
              anchorRef={existingAnchorRef}
              onUpdateComment={actions.updateText}
              onChangeStatus={(status) => actions.changeStatus(selectedComment.id, status)}
              onDeleteComment={(id) => actions.remove(id, selectedComment.id)}
              {...(canSendToChat ? { onSendToChat: () => actions.sendExistingToChat(selectedComment.id) } : {})}
              replies={comments.filter((c) => c.parentCommentId === selectedComment.id)}
              currentUserName={currentUser?.name ?? null}
              currentUserId={currentUser?.id ?? null}
              isAdmin={currentUser?.role === "admin"}
              onReply={(replyText) => actions.reply(selectedComment.id, replyText)}
              onClose={handleClosePopover}
            />
          </>
        )}
    </div>
  );
});
