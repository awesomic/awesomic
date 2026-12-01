import { useEffect, useMemo, useState } from "react";
import type { Comment, CommentViewport } from "@/api/types";
import { CheckIcon, XMarkIcon } from "@/components/icons";
import { commentVisibleOnVersion } from "@/components/task/session-version-picker-helpers";
import { Badge, Button, Checkbox } from "@/components/ui";
import { DEFAULT_FALLBACK_PHASE } from "@/lib/phases";
import { commentMatchesOverlayTarget } from "@/lib/presentation-canvas-helpers";
import { previewTypeForPath } from "@/lib/preview-type";
import { useAuthStore } from "@/stores/auth-store";
import { detachedQuoteKey, useCommentStore } from "@/stores/comment-store";
import { ACTION_BUTTON, ReplyComposer, ThreadMessage } from "./thread-parts";

const EMPTY: Comment[] = [];
const EMPTY_IDS: string[] = [];

interface CommentsPanelProps {
  taskId: string;
  viewport: CommentViewport;
  targetPath: string | null;
  /** Generation being viewed — only its comments are listed. */
  artifactVersion: number;
  /** False for a project viewer: they can comment but not send comments to the agent. */
  canSendToChat: boolean;
}

/** Left-pane comment threads shown in place of the chat while comment mode is
    on. Each thread shows its replies inline with a reply composer; clicking a
    thread focuses its pin on the preview. Multi-select reveals a bulk bar. */
export function CommentsPanel({ taskId, viewport, targetPath, artifactVersion, canSendToChat }: CommentsPanelProps) {
  const comments = useCommentStore((s) => s.comments[taskId] ?? EMPTY);
  const commentFilter = useCommentStore((s) => s.commentFilter);
  const focusedCommentId = useCommentStore((s) => s.focusedCommentId);
  const focusComment = useCommentStore((s) => s.focusComment);
  const addComment = useCommentStore((s) => s.addComment);
  const updateComment = useCommentStore((s) => s.updateComment);
  const removeComment = useCommentStore((s) => s.removeComment);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const stageComments = useCommentStore((s) => s.stageComments);
  const fetchComments = useCommentStore((s) => s.fetchComments);
  const detachedIds = useCommentStore((s) =>
    targetPath === null ? EMPTY_IDS : (s.detachedQuoteIds[detachedQuoteKey(taskId, targetPath)] ?? EMPTY_IDS),
  );
  const currentUser = useAuthStore((s) => s.user);

  useEffect(() => {
    void fetchComments(taskId).catch(() => {});
  }, [taskId, fetchComments]);

  const showingResolved = commentFilter === "resolved";

  // Root threads on the current view, scoped to the active filter — mirrors the
  // pins on the board (which read the same filter).
  const threads = useMemo(
    () =>
      comments.filter(
        (c) =>
          c.parentCommentId == null &&
          (showingResolved ? c.status === "resolved" : c.status !== "resolved") &&
          commentVisibleOnVersion(c, artifactVersion) &&
          commentMatchesOverlayTarget(c, viewport, null, null, targetPath),
      ),
    [comments, viewport, targetPath, artifactVersion, showingResolved],
  );

  const repliesFor = (rootId: string) =>
    comments.filter((c) => c.parentCommentId === rootId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const canManage = (c: Comment): boolean => {
    if (currentUser?.role === "admin") return true;
    if (c.authorId && currentUser?.id) return c.authorId === currentUser.id;
    if (c.author && currentUser?.name) return c.author === currentUser.name;
    return false;
  };

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [replyingId, setReplyingId] = useState<string | null>(null);

  // Drop ids that no longer exist so the bulk count stays honest.
  useEffect(() => {
    setSelected((prev) => {
      const live = new Set(threads.map((c) => c.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [threads]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const clearSelection = () => setSelected(new Set());

  const handleReply = async (rootId: string, text: string) => {
    await addComment(taskId, {
      stepId: DEFAULT_FALLBACK_PHASE,
      text,
      parentCommentId: rootId,
      viewport,
      artifactVersion,
      targetPath: targetPath ?? undefined,
    });
  };

  const bulkResolve = async () => {
    for (const id of selected) await updateComment(id, taskId, { status: "resolved" });
    clearSelection();
  };
  const bulkReopen = async () => {
    for (const id of selected) await updateComment(id, taskId, { status: "open" });
    clearSelection();
  };
  const bulkDelete = async () => {
    for (const id of selected) await removeComment(id, taskId);
    clearSelection();
  };
  // Tag the selected comments into the composer as chips and drop back to the
  // chat, where the user writes a prompt and sends them together.
  const bulkSendToChat = () => {
    stageComments(taskId, [...selected]);
    clearSelection();
    setCommentMode(false);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto px-2 py-1">
        {threads.length === 0 ? (
          <div className="flex h-full items-center justify-center px-6 text-center">
            <p className="text-sm text-muted-foreground">
              {showingResolved
                ? "No resolved comments yet."
                : previewTypeForPath(targetPath) === "markdown"
                  ? "No comments yet. Select text in the document to comment on it."
                  : "No comments yet. Click anywhere on the preview to leave one."}
            </p>
          </div>
        ) : (
          threads.map((root) => {
            const replies = repliesFor(root.id);
            return (
              <div key={root.id} className="py-3">
                {/* Clicking the root focuses its pin (scroll + highlight); the
                    interactive controls inside stop propagation. */}
                {/* biome-ignore lint/a11y/useKeyWithClickEvents: convenience focus target; checkbox + thread controls carry the real actions */}
                <div
                  className={`cursor-pointer rounded-md px-2 py-1 transition-colors hover:bg-muted ${
                    focusedCommentId === root.id ? "bg-muted" : ""
                  }`}
                  onClick={() => focusComment(root.id)}
                >
                  {root.anchorQuote != null && (
                    <PassageQuote quote={root.anchorQuote} detached={detachedIds.includes(root.id)} />
                  )}
                  <ThreadMessage
                    comment={root}
                    canManage={canManage(root)}
                    hoverActions
                    onUpdate={(value) => updateComment(root.id, taskId, { text: value })}
                    onDelete={() => removeComment(root.id, taskId)}
                    {...(showingResolved
                      ? { onReopen: () => void updateComment(root.id, taskId, { status: "open" }) }
                      : {
                          onResolve: () => void updateComment(root.id, taskId, { status: "resolved" }),
                          ...(canSendToChat && {
                            onSendToChat: () => {
                              stageComments(taskId, [root.id]);
                              setCommentMode(false);
                            },
                          }),
                        })}
                    trailing={
                      <Checkbox
                        checked={selected.has(root.id)}
                        onCheckedChange={() => toggle(root.id)}
                        onClick={(e) => e.stopPropagation()}
                        aria-label="Select comment"
                      />
                    }
                  />
                </div>

                {replies.length > 0 && (
                  // pr-1.5 nudges the reply ⋮ (no checkbox) 6px left so it isn't flush to the edge.
                  <div className="mt-3 ml-3 space-y-3 border-l border-border pr-1.5 pl-3">
                    {replies.map((reply) => (
                      <ThreadMessage
                        key={reply.id}
                        comment={reply}
                        canManage={canManage(reply)}
                        hoverActions
                        onUpdate={(value) => updateComment(reply.id, taskId, { text: value })}
                        onDelete={() => removeComment(reply.id, taskId)}
                      />
                    ))}
                  </div>
                )}

                {/* Reply affordance + composer align with the content edge
                    (px-2, same inset as the avatar/text), not the reply indent.
                    The button and the composer share one fixed-height box
                    (mt-1.5 + h-7), so opening/closing a reply swaps in place
                    without reflowing the thread — only one field is open at a
                    time, and a height change above would jump the list. */}
                <div className="mt-1.5 px-2">
                  {replyingId === root.id ? (
                    <ReplyComposer
                      autoFocus
                      hideAvatar
                      currentUserName={currentUser?.name ?? null}
                      onReply={async (text) => {
                        await handleReply(root.id, text);
                        setReplyingId(null);
                      }}
                    />
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 min-h-7 px-0 font-normal! text-muted-foreground hover:bg-transparent hover:text-foreground"
                      onClick={() => setReplyingId(root.id)}
                    >
                      Reply
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {selected.size > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2">
          {/* Count on the left; a clear-✕ reveals on hover and wipes the selection. */}
          <div className="group/sel -mx-1 flex items-center gap-1 rounded px-1">
            <span className="text-xs font-medium text-foreground">{selected.size} selected</span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Clear selection"
              onClick={clearSelection}
              className="size-5! opacity-0 transition-opacity group-hover/sel:opacity-100"
            >
              <XMarkIcon className="size-3.5" />
            </Button>
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            {showingResolved ? (
              <>
                <Button variant="destructive" size="sm" className={ACTION_BUTTON} onClick={bulkDelete}>
                  Delete
                </Button>
                <Button variant="secondary" size="sm" className={ACTION_BUTTON} onClick={bulkReopen}>
                  Reopen
                </Button>
              </>
            ) : (
              <>
                <Button variant="secondary" size="sm" className={ACTION_BUTTON} onClick={bulkResolve}>
                  <CheckIcon className="size-3.5" />
                  Mark as done
                </Button>
                {canSendToChat && (
                  <Button size="sm" className={ACTION_BUTTON} onClick={bulkSendToChat}>
                    Send to chat
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The passage a Markdown comment sits on, and whether the document still holds it. */
function PassageQuote({ quote, detached }: { quote: string; detached: boolean }) {
  return (
    <div className="mb-2 space-y-1">
      <p className="line-clamp-2 border-l-2 border-border pl-2 text-xs text-muted-foreground">
        {quote.replace(/\s+/g, " ")}
      </p>
      {detached && (
        <Badge variant="warning" size="sm">
          Passage not found in the current document
        </Badge>
      )}
    </div>
  );
}
