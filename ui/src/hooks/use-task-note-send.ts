// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { useCallback } from "react";
import { toast } from "sonner";
import { postTaskNote } from "../api/task-notes";
import { type TaskConversationAccess, useTaskConversationStore } from "../stores/task-conversation-store";
import { secureUuid } from "../utils/uuid";

export interface TaskNoteAuthor {
  id: string;
  name: string;
  avatarUrl: string | null;
}

/**
 * Sends a person's message on an assigned task (`POST /tasks/:id/notes`). The
 * message is drawn in the chat with its author before the request goes out; a
 * failed send takes it back out and says so, and a sent one swaps its stand-in id
 * for the server's, which the live event from the session carries too, so the
 * message is never drawn twice. Resolves true when the message was sent.
 */
export function useTaskNoteSend({
  taskId,
  access,
  sessionId,
  author,
  onSend,
}: {
  taskId: string;
  access: TaskConversationAccess | null;
  sessionId: string | null;
  author: TaskNoteAuthor | null;
  /** Runs as the message is drawn, e.g. to bring the chat back to its newest line. */
  onSend?: () => void;
}): (text: string) => Promise<boolean> {
  const mergeOptimisticMessage = useTaskConversationStore((s) => s.mergeOptimisticMessage);
  const discardOptimisticMessage = useTaskConversationStore((s) => s.discardOptimisticMessage);
  const loadLatest = useTaskConversationStore((s) => s.loadLatest);

  return useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body) return false;
      const idempotencyKey = secureUuid();
      const standInId = `note-pending-${idempotencyKey}`;
      // A chat with no session yet has no place to draw into; it reloads once the message is in.
      const target = access && sessionId && author ? { access, sessionId, author } : null;
      const draw = (id: string, seq?: number) => {
        if (!target) return;
        mergeOptimisticMessage(taskId, target.access, {
          id,
          sessionId: target.sessionId,
          ...(seq === undefined ? {} : { seq }),
          text: body,
          createdAt: new Date().toISOString(),
          author: target.author,
        });
      };
      draw(standInId);
      onSend?.();
      try {
        const note = await postTaskNote(taskId, body, idempotencyKey);
        if (target) {
          discardOptimisticMessage(taskId, target.access, standInId);
          const items = useTaskConversationStore.getState().tasks[taskId]?.items ?? [];
          if (!items.some((item) => item.id === note.messageId)) draw(note.messageId, note.seq);
        } else if (access) {
          void loadLatest(taskId, access);
        }
        return true;
      } catch (error) {
        if (target) discardOptimisticMessage(taskId, target.access, standInId);
        toast.error(error instanceof Error && error.message ? error.message : "Couldn't send your message");
        return false;
      }
    },
    [access, author, discardOptimisticMessage, loadLatest, mergeOptimisticMessage, onSend, sessionId, taskId],
  );
}
