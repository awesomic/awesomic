import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { deleteComment, updateComment } from "@/api/comments";
import {
  createGuestComment,
  deleteGuestComment,
  type GuestComment,
  listGuestComments,
  updateGuestComment,
} from "@/api/guest-comments";
import { createSessionComment, listSessionComments, type SessionComment } from "@/api/preview-comments";
import type { Comment } from "@/api/types";
import { XMarkIcon } from "@/components/icons";
import { Button, Input, Popover, PopoverAnchor, PopoverContent, Textarea } from "@/components/ui";
import { getGuestName, getOrCreateGuestId, MAX_GUEST_NAME_LENGTH, setGuestName } from "@/lib/guest-id";
import {
  anchoredPinPx,
  contentPercentToPx,
  isPinWithinViewport,
  isPreviewAnchorsMessage,
  isPreviewHitMessage,
  isPreviewScrolledMessage,
  PREVIEW_HITTEST_MESSAGE,
  PREVIEW_SCROLL_MESSAGE,
  PREVIEW_TRACK_MESSAGE,
  type PreviewAnchorRect,
  type PreviewScrollState,
  screenToContentPercent,
} from "@/lib/preview-comment-anchor";
import { uuid } from "@/utils/uuid";
import { CommentPin } from "./CommentPin";
import { ThreadMessage } from "./thread-parts";

interface Measurable {
  getBoundingClientRect(): DOMRect;
}

/** The comment shape the layer renders, normalized across the guest and the
    authenticated-member sources. */
export interface PreviewComment {
  id: string;
  text: string;
  status: "open" | "in_progress" | "resolved";
  nodeId: string | null;
  x: number | null;
  y: number | null;
  viewport: "desktop" | "tablet" | "mobile";
  artifactVersion: number | null;
  author: string | null;
  authorId: string | null;
  authorDetachedReason: "account_deleted" | null;
  parentCommentId: string | null;
  targetPath: string | null;
  createdAt: string;
}

export interface PinCoords {
  nodeId?: string;
  x: number;
  y: number;
}

/** Data plane injected into the layer: guest (own comments) or member (full thread). */
export interface PreviewCommentSource {
  comments: PreviewComment[];
  create(input: { coords: PinCoords; text: string; name?: string }): Promise<void>;
  reply(parentId: string, text: string): Promise<void>;
  edit(id: string, text: string): Promise<void>;
  remove(id: string): Promise<void>;
  canManage(comment: PreviewComment): boolean;
  /** Guest collects a display name before the first comment; a member doesn't. */
  requiresName: boolean;
  /** Guest: previously chosen name (hides the field). Member: their name. */
  savedName: string | null;
}

interface PendingPin {
  x: number;
  y: number;
  anchor?: { selector: string; offsetX: number; offsetY: number };
}

/** Adapt a PreviewComment to the shared ThreadMessage's Comment shape (it only
    reads author/createdAt/text; the rest are filler the type requires). */
export function toComment(c: PreviewComment): Comment {
  return {
    id: c.id,
    runId: null,
    stepId: "index",
    text: c.text,
    status: c.status,
    nodeId: c.nodeId,
    x: c.x,
    y: c.y,
    viewport: c.viewport,
    artifactVersion: c.artifactVersion,
    author: c.author,
    authorId: c.authorId,
    authorDetachedReason: c.authorDetachedReason,
    parentCommentId: c.parentCommentId,
    createdAt: c.createdAt,
    updatedAt: c.createdAt,
    targetPath: c.targetPath,
    targetArtifactRunId: null,
    targetArtifactPhase: null,
  };
}

function guestToPreview(g: GuestComment): PreviewComment {
  return {
    id: g.id,
    text: g.text,
    status: g.status,
    nodeId: g.nodeId,
    x: g.x,
    y: g.y,
    viewport: g.viewport,
    artifactVersion: g.artifactVersion,
    author: g.author,
    authorId: null,
    authorDetachedReason: null,
    parentCommentId: g.parentCommentId,
    targetPath: g.targetPath,
    createdAt: g.createdAt,
  };
}

export function sessionToPreview(s: SessionComment): PreviewComment {
  return {
    id: s.id,
    text: s.text,
    status: s.status,
    nodeId: s.nodeId,
    x: s.x,
    y: s.y,
    viewport: s.viewport,
    artifactVersion: s.artifactVersion,
    author: s.author,
    authorId: s.authorId,
    authorDetachedReason: s.authorDetachedReason,
    parentCommentId: s.parentCommentId,
    targetPath: s.targetPath,
    createdAt: s.createdAt,
  };
}

/** Persisted coords for a new pin: element-anchored (selector + intra-element
    offset) when the hit-test answered, else the click's content-%. */
function persistCoords(p: PendingPin): PinCoords {
  return p.anchor
    ? { nodeId: p.anchor.selector, x: p.anchor.offsetX * 100, y: p.anchor.offsetY * 100 }
    : { x: p.x, y: p.y };
}

/** Anonymous guest source: guest_id-scoped, sees only its own comments. */
export function useGuestCommentSource(sessionId: string, file: string): PreviewCommentSource {
  const guestIdRef = useRef<string>("");
  if (!guestIdRef.current) guestIdRef.current = getOrCreateGuestId();
  const [comments, setComments] = useState<PreviewComment[]>([]);

  useEffect(() => {
    let cancelled = false;
    void listGuestComments(sessionId, file, guestIdRef.current)
      .then((rows) => {
        if (!cancelled) setComments(rows.map(guestToPreview));
      })
      .catch(() => {
        // Public preview may not be shared yet, or offline — keep the empty set.
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, file]);

  const create = useCallback(
    async ({ coords, text, name }: { coords: PinCoords; text: string; name?: string }) => {
      const safeName = name?.trim() || getGuestName() || "Guest";
      setGuestName(safeName);
      const created = await createGuestComment(sessionId, {
        file,
        text,
        name: safeName,
        guestId: guestIdRef.current,
        viewport: "desktop",
        ...coords,
      });
      setComments((prev) => [...prev, guestToPreview(created)]);
    },
    [sessionId, file],
  );

  const reply = useCallback(
    async (parentId: string, text: string) => {
      const created = await createGuestComment(sessionId, {
        file,
        text,
        name: getGuestName() ?? "Guest",
        guestId: guestIdRef.current,
        parentCommentId: parentId,
      });
      setComments((prev) => [...prev, guestToPreview(created)]);
    },
    [sessionId, file],
  );

  const edit = useCallback(
    async (commentId: string, text: string) => {
      const updated = await updateGuestComment(sessionId, commentId, guestIdRef.current, text);
      setComments((prev) => prev.map((c) => (c.id === commentId ? guestToPreview(updated) : c)));
    },
    [sessionId],
  );

  const remove = useCallback(
    async (commentId: string) => {
      await deleteGuestComment(sessionId, commentId, guestIdRef.current);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
    },
    [sessionId],
  );

  return {
    comments,
    create,
    reply,
    edit,
    remove,
    canManage: () => true,
    requiresName: true,
    savedName: getGuestName(),
  };
}

/** Authenticated member source: project-access-scoped, sees the whole thread,
    authored as themselves. Edit/delete go through the task-scoped comment route
    (author-gated), so a member can only change their own. */
export function useMemberCommentSource(
  sessionId: string,
  file: string,
  user: { id: string; name: string },
): PreviewCommentSource {
  const [comments, setComments] = useState<PreviewComment[]>([]);

  useEffect(() => {
    let cancelled = false;
    void listSessionComments(sessionId, file)
      .then((rows) => {
        if (!cancelled) setComments(rows.map(sessionToPreview));
      })
      .catch(() => {
        if (!cancelled) setComments([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, file]);

  const create = useCallback(
    async ({ coords, text }: { coords: PinCoords; text: string }) => {
      const created = await createSessionComment(sessionId, { file, text, viewport: "desktop", ...coords });
      setComments((prev) => [...prev, sessionToPreview(created)]);
    },
    [sessionId, file],
  );

  const reply = useCallback(
    async (parentId: string, text: string) => {
      const created = await createSessionComment(sessionId, { file, text, parentCommentId: parentId });
      setComments((prev) => [...prev, sessionToPreview(created)]);
    },
    [sessionId, file],
  );

  const edit = useCallback(async (commentId: string, text: string) => {
    const updated = await updateComment(commentId, { text });
    setComments((prev) => prev.map((c) => (c.id === commentId ? { ...c, text: updated.text } : c)));
  }, []);

  const remove = useCallback(async (commentId: string) => {
    await deleteComment(commentId);
    setComments((prev) => prev.filter((c) => c.id !== commentId));
  }, []);

  const canManage = useCallback((comment: PreviewComment) => comment.authorId === user.id, [user.id]);

  return { comments, create, reply, edit, remove, canManage, requiresName: false, savedName: user.name };
}

interface PreviewCommentLayerProps {
  source: PreviewCommentSource;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  /** When false the layer is dormant: no pins, no click-to-create. */
  interactive: boolean;
}

/** Pin anchoring over the cross-origin preview iframe; data plane injected via `source`. */
export function PreviewCommentLayer({ source, iframeRef, interactive }: PreviewCommentLayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const newAnchorRef = useRef<HTMLDivElement>(null);
  const existingAnchorRef = useRef<HTMLDivElement>(null);

  const { comments } = source;
  const [pending, setPending] = useState<PendingPin | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [anchorRects, setAnchorRects] = useState<Map<string, PreviewAnchorRect>>(new Map());
  const [scroll, setScroll] = useState<PreviewScrollState | null>(null);
  const pendingHitReqRef = useRef<string | null>(null);

  const rootPins = useMemo(
    () => comments.filter((c) => c.parentCommentId == null && c.x != null && c.y != null),
    [comments],
  );

  // Live scroll + anchor reports from the injected preview runtime (the iframe is
  // opaque cross-origin, so postMessage is the only channel).
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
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

  const pinRenderPos = useCallback(
    (comment: PreviewComment): { left: string; top: string; visible: boolean } => {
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

  // Tell the runtime which element-anchored pins to track.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const anchors = rootPins.filter((c) => c.nodeId).map((c) => ({ id: c.id, selector: c.nodeId as string }));
    // Sandboxed opaque-origin preview iframe (allow-scripts): "*" is the only usable target; payload is non-sensitive UI coords.
    // nosemgrep
    win.postMessage({ type: PREVIEW_TRACK_MESSAGE, anchors }, "*");
  }, [rootPins, iframeRef]);

  useEffect(() => {
    if (!interactive) setPending(null);
  }, [interactive]);

  // The overlay sits above the iframe and swallows the wheel; relay deltas to the
  // injected scroll-relay so the preview still scrolls under comment mode.
  useEffect(() => {
    if (!interactive) return;
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      e.preventDefault();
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
      // Sandboxed opaque-origin preview — no concrete origin to name; payload is
      // non-sensitive scroll deltas.
      // nosemgrep
      win.postMessage({ type: PREVIEW_SCROLL_MESSAGE, deltaX, deltaY }, "*");
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [interactive, iframeRef]);

  const handleOverlayClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.detail !== 1) return;
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const x = scroll
        ? screenToContentPercent(e.clientX, rect.left, 1, scroll.scrollLeft, scroll.scrollWidth)
        : ((e.clientX - rect.left) / rect.width) * 100;
      const y = scroll
        ? screenToContentPercent(e.clientY, rect.top, 1, scroll.scrollTop, scroll.scrollHeight)
        : ((e.clientY - rect.top) / rect.height) * 100;

      setSelectedId(null);
      setPending({ x, y });
      const win = iframeRef.current?.contentWindow;
      if (win) {
        const requestId = uuid();
        pendingHitReqRef.current = requestId;
        // nosemgrep
        win.postMessage(
          { type: PREVIEW_HITTEST_MESSAGE, requestId, x: e.clientX - rect.left, y: e.clientY - rect.top },
          "*",
        );
      } else {
        pendingHitReqRef.current = null;
      }
    },
    [iframeRef, scroll],
  );

  const handleCreate = useCallback(
    async (name: string, text: string) => {
      if (!pending) return;
      await source.create({ coords: persistCoords(pending), text, name });
      setPending(null);
    },
    [pending, source],
  );

  const selectedComment = selectedId ? (rootPins.find((c) => c.id === selectedId) ?? null) : null;
  const hasContainer = containerRef.current !== null;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pin-placement overlay captures a click to read drop coordinates
    // biome-ignore lint/a11y/useKeyWithClickEvents: coordinate-based pin placement has no keyboard equivalent
    <div
      ref={containerRef}
      data-guest-comment-overlay="true"
      className={`absolute inset-0 ${interactive ? "z-10 cursor-crosshair" : "z-[5] pointer-events-none"}`}
      onClick={interactive ? handleOverlayClick : undefined}
    >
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
              status="open"
              isSelected={comment.id === selectedId}
              onClick={() => {
                setSelectedId((prev) => (prev === comment.id ? null : comment.id));
                setPending(null);
              }}
            />
          );
        })}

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
          <ComposePopover
            anchorRef={newAnchorRef}
            requiresName={source.requiresName}
            savedName={source.savedName}
            onSubmit={handleCreate}
            onClose={() => setPending(null)}
          />
        </>
      )}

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
            <ThreadPopover
              anchorRef={existingAnchorRef}
              comment={selectedComment}
              replies={comments.filter((c) => c.parentCommentId === selectedComment.id)}
              canManage={source.canManage}
              onReply={(text) => source.reply(selectedComment.id, text)}
              onEdit={source.edit}
              onDelete={async (id) => {
                await source.remove(id);
                setSelectedId((prev) => (prev === id ? null : prev));
              }}
              onClose={() => setSelectedId(null)}
            />
          </>
        )}
    </div>
  );
}

interface PreviewCommentsProps {
  sessionId: string;
  file: string;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  interactive: boolean;
}

/** Anonymous-visitor wrapper: own guest comments, with a name prompt. */
export function GuestPreviewComments({ sessionId, file, iframeRef, interactive }: PreviewCommentsProps) {
  const source = useGuestCommentSource(sessionId, file);
  return <PreviewCommentLayer source={source} iframeRef={iframeRef} interactive={interactive} />;
}

/** Signed-in wrapper: whole thread, authored as the member themselves. */
export function MemberPreviewComments({
  sessionId,
  file,
  iframeRef,
  interactive,
  user,
}: PreviewCommentsProps & { user: { id: string; name: string } }) {
  const source = useMemberCommentSource(sessionId, file, user);
  return <PreviewCommentLayer source={source} iframeRef={iframeRef} interactive={interactive} />;
}

const POPOVER_CONTENT_CLASS = "w-72 gap-0! p-4!";

function popoverGuards(e: React.SyntheticEvent) {
  e.stopPropagation();
}

/** New comment: an optional name field (guests, until named) plus the text. */
function ComposePopover({
  anchorRef,
  requiresName,
  savedName,
  onSubmit,
  onClose,
}: {
  anchorRef: RefObject<HTMLDivElement | null>;
  requiresName: boolean;
  savedName: string | null;
  onSubmit: (name: string, text: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const needsNameField = requiresName && !savedName;
  const [name, setName] = useState(savedName ?? "");
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (needsNameField) nameRef.current?.focus();
    else textareaRef.current?.focus();
  }, [needsNameField]);

  const canSubmit = (!needsNameField || Boolean(name.trim())) && Boolean(text.trim());
  const submit = () => {
    if (!canSubmit) return;
    void onSubmit(name.trim(), text.trim());
  };

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<Measurable>} />
      <PopoverContent
        side="right"
        align="start"
        sideOffset={12}
        collisionPadding={12}
        avoidCollisions
        className={POPOVER_CONTENT_CLASS}
        onClick={popoverGuards}
        onMouseDown={popoverGuards}
        onPointerDown={popoverGuards}
      >
        <div className="relative flex items-center gap-2">
          <span className="font-heading text-sm font-medium text-foreground">Comment</span>
          <div className="absolute top-1/2 right-0 flex -translate-y-1/2 items-center gap-0.5">
            <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
              <XMarkIcon className="size-4" />
            </Button>
          </div>
        </div>
        {needsNameField && (
          <Input
            ref={nameRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={MAX_GUEST_NAME_LENGTH}
            placeholder="Your name"
            className="mt-3 h-8"
          />
        )}
        <Textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
          }}
          placeholder="Leave a comment…"
          className="mt-3 h-24 resize-none"
        />
        <div className="mt-3 flex items-center gap-2">
          <Button size="sm" className="h-7 min-h-7 flex-1 font-normal!" disabled={!canSubmit} onClick={submit}>
            Add comment
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** View a comment thread: edit / delete / reply, gated per message by
    `canManage`. No resolve / send-to-chat. */
function ThreadPopover({
  anchorRef,
  comment,
  replies,
  canManage,
  onReply,
  onEdit,
  onDelete,
  onClose,
}: {
  anchorRef: RefObject<HTMLDivElement | null>;
  comment: PreviewComment;
  replies: PreviewComment[];
  canManage: (comment: PreviewComment) => boolean;
  onReply: (text: string) => void | Promise<void>;
  onEdit: (commentId: string, text: string) => void | Promise<void>;
  onDelete: (commentId: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const [reply, setReply] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const messages = [comment, ...replies];

  const prevCount = useRef(messages.length);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && messages.length > prevCount.current) el.scrollTop = el.scrollHeight;
    prevCount.current = messages.length;
  }, [messages.length]);

  const sendReply = () => {
    const trimmed = reply.trim();
    if (!trimmed) return;
    void onReply(trimmed);
    setReply("");
  };

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<Measurable>} />
      <PopoverContent
        side="right"
        align="start"
        sideOffset={12}
        collisionPadding={12}
        avoidCollisions
        className={POPOVER_CONTENT_CLASS}
        onClick={popoverGuards}
        onMouseDown={popoverGuards}
        onPointerDown={popoverGuards}
      >
        <div ref={scrollRef} className="-mx-2 max-h-96 space-y-3.5 overflow-y-auto px-2 pb-2">
          {messages.map((message) => (
            <ThreadMessage
              key={message.id}
              comment={toComment(message)}
              canManage={canManage(message)}
              hoverActions
              onUpdate={(text) => onEdit(message.id, text)}
              onDelete={() => onDelete(message.id)}
            />
          ))}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <Input
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                sendReply();
              }
            }}
            placeholder="Reply…"
            className="h-7"
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}
