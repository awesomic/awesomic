import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Comment } from "@/api/types";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { clampIntoView, type ViewBox } from "@/lib/clamp-into-view";
import { clearCommentHighlights, setCommentHighlights } from "@/lib/comment-highlights";
import { commentMatchesOverlayTarget } from "@/lib/presentation-canvas-helpers";
import {
  type BuiltTextQuote,
  buildTextQuote,
  findTextQuote,
  MAX_ANCHOR_QUOTE_CHARS,
  type TextOffsets,
  type TextQuoteAnchor,
} from "@/lib/text-quote-anchor";
import { boundariesToRange, rangeToTextOffsets, textOffsetsToBoundaries } from "@/lib/text-quote-dom";
import { useAuthStore } from "@/stores/auth-store";
import { useCommentStore } from "@/stores/comment-store";
import { usePreviewStore } from "@/stores/preview-store";
import { CommentPin } from "./CommentPin";
import { CommentPopover } from "./CommentPopover";
import { locatePassages, markdownCommentPaint } from "./markdown-comment-paint";
import { useCommentThreadActions } from "./use-comment-thread-actions";

const EMPTY: Comment[] = [];
/** Wait for the selection to settle (a drag, a long-press on a phone) before offering Comment. */
const SELECTION_SETTLE_MS = 200;
/** Pins sit in the scroll area's right padding (`pr-10` in MarkdownDocument), 8px clear of its edge. */
const PIN_LEFT = "calc(100% - 20px)";
/** The Comment button's size until it is measured. */
const COMMENT_BUTTON_SIZE = { width: 88, height: 28 };
/** The Comment button sits this far below the selection's end. */
const COMMENT_BUTTON_GAP = 4;

/** A preview's comment settings: which task, which file, and what the viewer may do. */
export interface PreviewCommentConfig {
  taskId: string;
  targetPath: string;
  /** Comment mode is on: threads show and new comments can be left. */
  interactive: boolean;
  /** Generation the comments belong to — stamped on new comments. */
  artifactVersion: number;
  /** False for a project viewer: comments stay plain and never reach the agent. */
  canSendToChat: boolean;
  /** Fullscreen: keep comment mode on after "Send to chat" (no composer here). */
  keepModeOnSendToChat?: boolean;
}

interface MarkdownCommentLayerProps {
  config: PreviewCommentConfig;
  articleRef: RefObject<HTMLElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  /**
   * The rendered document: "" for a loaded empty one, null while a new one
   * renders. Each new one re-finds every passage.
   */
  renderedHtml: string | null;
}

/** A point in the scroll area's content, in CSS px. */
interface ContentPoint {
  left: number;
  top: number;
}

interface SelectionDraft {
  built: BuiltTextQuote;
  /** The selection's end, in content px. */
  at: ContentPoint;
  /** The part of the content visible when the selection settled. */
  view: ViewBox;
}

interface PendingPassage extends TextOffsets {
  anchor: TextQuoteAnchor;
  at: ContentPoint;
  /** False once a new render no longer holds the passage: the draft stays open but paints nothing. */
  located: boolean;
}

/**
 * Comments on passages of a rendered Markdown document. Selecting text in comment
 * mode offers a Comment button; a thread is a numbered pin in the right gutter
 * beside its passage, which is highlighted. Each passage is found again by its
 * quoted text whenever the document renders, so it follows edits; a passage the
 * document no longer holds is reported to the comment store as detached.
 */
export function MarkdownCommentLayer({
  config,
  articleRef,
  scrollRef,
  renderedHtml,
}: MarkdownCommentLayerProps): ReactElement {
  const { taskId, targetPath, interactive, artifactVersion, canSendToChat, keepModeOnSendToChat = false } = config;
  const ownerId = useId();
  const comments = useCommentStore((s) => s.comments[taskId] ?? EMPTY);
  const commentFilter = useCommentStore((s) => s.commentFilter);
  const selectedCommentId = useCommentStore((s) => s.selectedCommentId);
  const focusedCommentId = useCommentStore((s) => s.focusedCommentId);
  const focusTick = useCommentStore((s) => s.focusTick);
  const selectComment = useCommentStore((s) => s.selectComment);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const fetchComments = useCommentStore((s) => s.fetchComments);
  const setDetachedQuoteIds = useCommentStore((s) => s.setDetachedQuoteIds);
  const currentUser = useAuthStore((s) => s.user);
  const viewport = usePreviewStore((s) => s.viewport);
  const actions = useCommentThreadActions({
    threadId: taskId,
    viewport,
    artifactVersion,
    targetPath,
    targetArtifactRunId: null,
    targetArtifactPhase: null,
    keepModeOnSendToChat,
  });

  useEffect(() => {
    void fetchComments(taskId).catch((err) => {
      console.error("Comment load failed", err);
    });
  }, [taskId, fetchComments]);

  // Root threads on passages of this document, in the order they were left.
  const passageThreads = useMemo(
    () =>
      comments.filter(
        (c) =>
          c.parentCommentId == null &&
          c.anchorQuote != null &&
          commentMatchesOverlayTarget(c, viewport, null, null, targetPath),
      ),
    [comments, viewport, targetPath],
  );

  // Where each passage is in the document now. Recomputed after every render of
  // the document (the article's DOM is replaced) and every change to the threads.
  // An empty document is a real render (every passage is gone); a pending one is not.
  const [located, setLocated] = useState<Map<string, TextOffsets>>(() => new Map());
  const documentText = useCallback((): string | null => {
    if (renderedHtml === "") return "";
    const article = articleRef.current;
    return article && renderedHtml ? (article.textContent ?? "") : null;
  }, [articleRef, renderedHtml]);
  useLayoutEffect(() => {
    const text = documentText();
    if (text === null) return;
    const found = locatePassages(text, passageThreads);
    setLocated(found.located);
    setDetachedQuoteIds(taskId, targetPath, found.detached);
  }, [documentText, passageThreads, setDetachedQuoteIds, taskId, targetPath]);

  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [pending, setPending] = useState<PendingPassage | null>(null);

  // A new render of the document: a settled selection pointed into the old one,
  // and a comment being written follows its passage into the new one (its typed
  // text lives in the popover, which stays open). A passage the new document no
  // longer holds keeps the draft open, unpainted; it saves as a detached comment.
  useLayoutEffect(() => {
    setSelection(null);
    const text = documentText();
    if (text === null) return;
    setPending((draft) => {
      if (!draft) return draft;
      const found = findTextQuote(text, draft.anchor);
      return found ? { ...draft, ...found, located: true } : { ...draft, located: false };
    });
  }, [documentText]);

  const rangeFor = useCallback(
    (offsets: TextOffsets): Range | null => {
      const article = articleRef.current;
      if (!article) return null;
      const boundaries = textOffsetsToBoundaries(article, offsets.start, offsets.end);
      return boundaries ? boundariesToRange(article.ownerDocument, boundaries) : null;
    },
    [articleRef],
  );

  /** A viewport rect as a point in the scroll area's content. */
  const toContentPoint = useCallback(
    (rect: DOMRect, edge: "start" | "end"): ContentPoint | null => {
      const scroller = scrollRef.current;
      if (!scroller) return null;
      const frame = scroller.getBoundingClientRect();
      return {
        left: (edge === "end" ? rect.right : rect.left) - frame.left + scroller.scrollLeft,
        top: (edge === "end" ? rect.bottom : rect.top + rect.height / 2) - frame.top + scroller.scrollTop,
      };
    },
    [scrollRef],
  );

  /** The part of the scroll area's content that is on screen. */
  const visibleView = useCallback((): ViewBox | null => {
    const scroller = scrollRef.current;
    if (!scroller) return null;
    return {
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
      width: scroller.clientWidth,
      height: scroller.clientHeight,
    };
  }, [scrollRef]);

  // Pins and highlights mirror the panel's filter: a thread that leaves the list
  // (resolved in the open view, deleted, detached) stops painting at once.
  const paint = useMemo(
    () =>
      markdownCommentPaint({
        threads: passageThreads,
        located,
        filter: commentFilter,
        interactive,
        selectedId: selectedCommentId,
        focusedId: focusedCommentId,
        hasLocatedDraft: pending?.located === true,
      }),
    [passageThreads, located, commentFilter, interactive, selectedCommentId, focusedCommentId, pending],
  );

  // Each pin's height beside its passage; re-measured when the document reflows.
  const [pinTops, setPinTops] = useState<Map<string, number>>(() => new Map());
  const [layoutTick, setLayoutTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new render can bring a new article element
  useEffect(() => {
    const article = articleRef.current;
    if (!article || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setLayoutTick((tick) => tick + 1));
    observer.observe(article);
    return () => observer.disconnect();
  }, [articleRef, renderedHtml]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutTick re-measures after a reflow
  useLayoutEffect(() => {
    const tops = new Map<string, number>();
    const passages: Range[] = [];
    const active: Range[] = [];
    // A focused thread is measured even unpainted, so a composer chip can scroll to it.
    const focused = focusedCommentId && located.has(focusedCommentId) ? [focusedCommentId] : [];
    for (const id of new Set([...paint.pinIds, ...paint.activeIds, ...focused])) {
      const offsets = located.get(id);
      const range = offsets ? rangeFor(offsets) : null;
      if (!range) continue;
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      const point = toContentPoint(rect, "start");
      if (point) tops.set(id, point.top);
      if (paint.passageIds.includes(id)) passages.push(range);
      if (paint.activeIds.includes(id)) active.push(range);
    }
    const draftRange = paint.paintDraft && pending ? rangeFor(pending) : null;
    if (draftRange) active.push(draftRange);
    setPinTops(tops);
    setCommentHighlights(ownerId, { passages, active });
  }, [paint, located, focusedCommentId, rangeFor, toContentPoint, pending, ownerId, layoutTick, renderedHtml]);
  useEffect(() => () => clearCommentHighlights(ownerId), [ownerId]);

  // Offer Comment for a settled, non-empty selection inside the document. The
  // selection event fires for mouse, keyboard and a phone's long-press alike.
  useEffect(() => {
    if (!interactive) {
      setSelection(null);
      setPending(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      const article = articleRef.current;
      const current = document.getSelection();
      if (!article || !current || current.rangeCount === 0 || current.isCollapsed) {
        setSelection(null);
        return;
      }
      const range = current.getRangeAt(0);
      // A drag that runs past the document comments on the part inside it.
      const offsets = rangeToTextOffsets(article, range);
      const rects = range.getClientRects();
      const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
      const at = offsets ? toContentPoint(last, "end") : null;
      const view = visibleView();
      if (!offsets || !at || !view) {
        setSelection(null);
        return;
      }
      const built = buildTextQuote(article.textContent ?? "", offsets.start, offsets.end);
      setSelection(built.kind === "empty" ? null : { built, at, view });
    };
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(read, SELECTION_SETTLE_MS);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [interactive, articleRef, toContentPoint, visibleView]);

  // Two-step Escape, as on HTML previews: the first closes what is open, the
  // second leaves comment mode. Read in the capture phase, before the popover's
  // own Escape closes it and re-renders this layer with nothing open.
  useEffect(() => {
    if (!interactive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (selectedCommentId || pending) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) return;
      if (document.querySelector('[role="menu"]')) return;
      setCommentMode(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [interactive, selectedCommentId, pending, setCommentMode]);

  // The Comments panel or a composer chip focused a thread: bring its passage
  // into view. Keyed on focusTick so a repeat request scrolls again.
  const lastScrolledTickRef = useRef(-1);
  useEffect(() => {
    if (!focusedCommentId || lastScrolledTickRef.current === focusTick) return;
    const top = pinTops.get(focusedCommentId);
    const scroller = scrollRef.current;
    if (top === undefined || !scroller) return;
    lastScrolledTickRef.current = focusTick;
    if (top >= scroller.scrollTop && top <= scroller.scrollTop + scroller.clientHeight) return;
    scroller.scrollTo({ top: Math.max(0, top - scroller.clientHeight / 3), behavior: "smooth" });
  }, [focusedCommentId, focusTick, pinTops, scrollRef]);

  // The Comment button starts just below the selection's end and stays on screen.
  const buttonRef = useRef<HTMLDivElement>(null);
  const [buttonSize, setButtonSize] = useState(COMMENT_BUTTON_SIZE);
  useLayoutEffect(() => {
    const el = buttonRef.current;
    if (!el || !selection) return;
    const measured = { width: el.offsetWidth, height: el.offsetHeight };
    if (measured.width > 0 && (measured.width !== buttonSize.width || measured.height !== buttonSize.height)) {
      setButtonSize(measured);
    }
  }, [selection, buttonSize]);
  const buttonAt = selection
    ? clampIntoView({ left: selection.at.left, top: selection.at.top + COMMENT_BUTTON_GAP }, buttonSize, selection.view)
    : null;

  const startComment = () => {
    if (selection?.built.kind !== "ok" || !buttonAt) return;
    const { anchor, start, end } = selection.built;
    // The popover opens where the button was, so it too starts on screen.
    setPending({ anchor, start, end, at: buttonAt, located: true });
    setSelection(null);
    selectComment(null);
    document.getSelection()?.removeAllRanges();
  };
  const passageFields = (passage: PendingPassage) => ({
    anchorQuote: passage.anchor.quote,
    anchorPrefix: passage.anchor.prefix,
    anchorSuffix: passage.anchor.suffix,
  });
  const submitNew = async (text: string) => {
    if (!pending) return;
    await actions.create(passageFields(pending), text);
    setPending(null);
  };
  const sendNewToChat = async (text: string) => {
    if (!pending) return;
    await actions.sendNewToChat(passageFields(pending), text);
    setPending(null);
  };
  const closePopover = () => {
    setPending(null);
    selectComment(null);
  };

  const newAnchorRef = useRef<HTMLDivElement>(null);
  const existingAnchorRef = useRef<HTMLDivElement>(null);
  const threadById = new Map(passageThreads.map((c) => [c.id, c]));
  const selectedComment =
    interactive && selectedCommentId && paint.listed.includes(selectedCommentId)
      ? (threadById.get(selectedCommentId) ?? null)
      : null;
  const selectedTop = selectedComment ? pinTops.get(selectedComment.id) : undefined;
  const pins = paint.pinIds.flatMap((id) => threadById.get(id) ?? []);

  return (
    <>
      {pins.map((comment) => {
        const top = pinTops.get(comment.id);
        if (top === undefined) return null;
        const index = paint.listed.indexOf(comment.id);
        return (
          <CommentPin
            key={comment.id}
            index={index}
            left={PIN_LEFT}
            top={`${top}px`}
            status={comment.status}
            isSelected={comment.id === selectedCommentId || comment.id === focusedCommentId}
            onClick={() => {
              selectComment(comment.id === selectedCommentId ? null : comment.id);
              setPending(null);
            }}
          />
        );
      })}

      {interactive && selection && buttonAt && !pending ? (
        <div ref={buttonRef} className="absolute z-10" style={{ left: buttonAt.left, top: buttonAt.top }}>
          {selection.built.kind === "too_long" ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <Button type="button" size="xs" disabled>
                    Comment
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent>
                Select up to {MAX_ANCHOR_QUOTE_CHARS.toLocaleString("en-US")} characters to comment
              </TooltipContent>
            </Tooltip>
          ) : (
            <Button
              type="button"
              size="xs"
              // Keep the selection while the button takes the press.
              onMouseDown={(event) => event.preventDefault()}
              onClick={startComment}
            >
              Comment
            </Button>
          )}
        </div>
      ) : null}

      {interactive && pending ? (
        <>
          <div
            ref={newAnchorRef}
            aria-hidden="true"
            className="pointer-events-none absolute"
            style={{ left: pending.at.left, top: pending.at.top, width: 0, height: 0 }}
          />
          <CommentPopover
            mode="new"
            anchorRef={newAnchorRef}
            viewport={viewport}
            onSubmit={submitNew}
            {...(canSendToChat ? { onSendToChat: sendNewToChat } : {})}
            onClose={closePopover}
          />
        </>
      ) : null}

      {interactive && selectedComment && selectedTop !== undefined && !pending ? (
        <>
          <div
            ref={existingAnchorRef}
            aria-hidden="true"
            className="pointer-events-none absolute"
            style={{ left: PIN_LEFT, top: selectedTop, width: 0, height: 0 }}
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
            onReply={(text) => actions.reply(selectedComment.id, text)}
            onClose={closePopover}
          />
        </>
      ) : null}
    </>
  );
}
