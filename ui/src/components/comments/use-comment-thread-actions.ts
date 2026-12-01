import { useCallback, useMemo } from "react";
import type { Comment, CommentStatus, CommentViewport, CreateCommentRequest } from "@/api/types";
import { DEFAULT_FALLBACK_PHASE } from "@/lib/phases";
import { useCommentStore } from "@/stores/comment-store";

/** Where a new comment sits: a point on a page, or a passage of a document. */
type NewCommentAnchor = Pick<
  CreateCommentRequest,
  "nodeId" | "x" | "y" | "anchorQuote" | "anchorPrefix" | "anchorSuffix"
>;

interface CommentThreadTarget {
  /** The task whose comments these are; empty while none is known. */
  threadId: string;
  viewport: CommentViewport;
  artifactVersion: number;
  targetPath: string | null;
  targetArtifactRunId: string | null;
  targetArtifactPhase: string | null;
  /** Fullscreen keeps comment mode on after "Send to chat" (it has no composer). */
  keepModeOnSendToChat: boolean;
}

interface CommentThreadActions {
  create: (anchor: NewCommentAnchor, text: string) => Promise<Comment | null>;
  /** Creates the comment and tags it into the composer as a chip. */
  sendNewToChat: (anchor: NewCommentAnchor, text: string) => Promise<void>;
  sendExistingToChat: (commentId: string) => void;
  reply: (parentId: string, text: string) => Promise<void>;
  updateText: (commentId: string, text: string) => Promise<void>;
  /** Resolves or reopens a thread, closing it when it leaves the list being shown. */
  changeStatus: (rootId: string, status: CommentStatus) => Promise<void>;
  /** Deletes a message; deleting the thread's root closes the thread. */
  remove: (commentId: string, rootId: string) => Promise<void>;
}

/**
 * The comment thread actions the HTML pin overlay and the Markdown passage layer
 * share: what a new comment, a reply, a status change or "Send to chat" writes.
 * Each surface owns only where its new comment sits and how it shows threads.
 */
export function useCommentThreadActions({
  threadId,
  viewport,
  artifactVersion,
  targetPath,
  targetArtifactRunId,
  targetArtifactPhase,
  keepModeOnSendToChat,
}: CommentThreadTarget): CommentThreadActions {
  const addComment = useCommentStore((s) => s.addComment);
  const updateComment = useCommentStore((s) => s.updateComment);
  const removeComment = useCommentStore((s) => s.removeComment);
  const selectComment = useCommentStore((s) => s.selectComment);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const stageComments = useCommentStore((s) => s.stageComments);

  const fields = useMemo(
    () => ({
      stepId: DEFAULT_FALLBACK_PHASE,
      viewport,
      artifactVersion,
      targetPath: targetPath ?? undefined,
      targetArtifactRunId: targetArtifactRunId ?? undefined,
      targetArtifactPhase: targetArtifactPhase ?? undefined,
    }),
    [viewport, artifactVersion, targetPath, targetArtifactRunId, targetArtifactPhase],
  );

  const create = useCallback(
    async (anchor: NewCommentAnchor, text: string) => {
      if (!threadId) return null;
      if (anchor.anchorQuote != null) {
        // A passage has no generation step or device width: the server's own defaults stand.
        const { stepId: _stepId, viewport: _viewport, ...passageFields } = fields;
        return addComment(threadId, { ...passageFields, ...anchor, text });
      }
      return addComment(threadId, { ...fields, ...anchor, text });
    },
    [threadId, addComment, fields],
  );

  // Send to chat (new comment): persist it, tag it into the composer as a chip,
  // and drop back to the chat where the user writes a prompt and sends it.
  const sendNewToChat = useCallback(
    async (anchor: NewCommentAnchor, text: string) => {
      const created = await create(anchor, text);
      if (!created) return;
      stageComments(threadId, [created.id]);
      if (!keepModeOnSendToChat) setCommentMode(false);
    },
    [create, stageComments, threadId, keepModeOnSendToChat, setCommentMode],
  );

  // Send to chat (existing comment): tag it into the composer as a chip, no re-create.
  const sendExistingToChat = useCallback(
    (commentId: string) => {
      if (!threadId) return;
      selectComment(null);
      stageComments(threadId, [commentId]);
      if (!keepModeOnSendToChat) setCommentMode(false);
    },
    [threadId, selectComment, stageComments, keepModeOnSendToChat, setCommentMode],
  );

  // A reply is a child comment carrying parentCommentId and no anchor: it lives
  // in its parent's thread, never as a pin or passage of its own.
  const reply = useCallback(
    async (parentId: string, text: string) => {
      if (!threadId) return;
      await addComment(threadId, { ...fields, text, parentCommentId: parentId });
    },
    [threadId, addComment, fields],
  );

  const updateText = useCallback(
    (commentId: string, text: string) => updateComment(commentId, threadId, { text }),
    [updateComment, threadId],
  );

  const changeStatus = useCallback(
    async (rootId: string, status: CommentStatus) => {
      await updateComment(rootId, threadId, { status });
      // A status change can move the thread out of the active filter (resolve in
      // the open view, reopen in the resolved view): dismiss it so the board and
      // the panel stay in sync.
      const filter = useCommentStore.getState().commentFilter;
      const stillVisible = filter === "resolved" ? status === "resolved" : status !== "resolved";
      if (!stillVisible) selectComment(null);
    },
    [updateComment, threadId, selectComment],
  );

  const remove = useCallback(
    async (commentId: string, rootId: string) => {
      await removeComment(commentId, threadId);
      // Deleting the root removes the thread; deleting a reply leaves it open.
      if (commentId === rootId) selectComment(null);
    },
    [removeComment, threadId, selectComment],
  );

  return useMemo(
    () => ({ create, sendNewToChat, sendExistingToChat, reply, updateText, changeStatus, remove }),
    [create, sendNewToChat, sendExistingToChat, reply, updateText, changeStatus, remove],
  );
}
