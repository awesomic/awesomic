import { useCallback } from "react";
import { toast } from "sonner";
import { archiveTask, unarchiveTask } from "@/api/tasks";
import { displayPaths } from "@/lib/display-paths";
import { announceHomeBoardStale } from "@/lib/home-board-stale";
import { renameTaskTitle } from "@/lib/task-rename";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import { restoreUnarchivedTask, snapshotTaskForUndo, useTaskStore } from "@/stores/task-store";

export interface MobileChatRowActions {
  archiveChat: (id: string, title: string) => void;
  toggleRead: (id: string, activityIso: string | null, wasUnread: boolean) => void;
  renameChat: (id: string, title: string) => void;
  /** Opening a chat reads it, wherever the row lives. */
  readOnOpen: (id: string, activityIso: string | null) => void;
}

/**
 * What a chat row can do on a phone, wherever the row appears — the Recents list
 * and a project's chats both hand these to the same row component, so the swipe
 * that archives a chat in one place archives it in the other.
 */
export function useMobileChatRowActions(): MobileChatRowActions {
  const archiveChat = useCallback((id: string, title: string) => {
    const store = useTaskStore.getState();
    const undoSnapshot = snapshotTaskForUndo(id);
    const restore = () => {
      void unarchiveTask(id)
        .then(() => {
          restoreUnarchivedTask(undoSnapshot);
          announceHomeBoardStale();
        })
        .catch(() => toast.error("Couldn't bring that chat back."));
    };
    store.beginTaskRemoval(id);
    void archiveTask(id)
      .then(() => {
        // No list re-read: the committed removal stays dated and tombstoned, so
        // a `/tasks` response that left before the archive committed still
        // cannot put the row back.
        store.endTaskRemoval(id, true);
        // A person's task also left My tasks (and the Marketplace when linked): an open board re-reads.
        announceHomeBoardStale();
        toast.success(`Archived “${displayPaths(title)}”`, { action: { label: "Undo", onClick: restore } });
      })
      .catch(() => {
        store.endTaskRemoval(id);
        toast.error("Couldn't archive this chat. Try again.");
        // A failed request may still have committed on the server; the shell's
        // one-page refresh settles that (failures only, never the happy path).
        void store.fetchTasks().catch(() => {});
      });
  }, []);

  const toggleRead = useCallback((id: string, activityIso: string | null, wasUnread: boolean) => {
    const store = useInboxReadStore.getState();
    if (wasUnread) store.markReadEverywhere(id, activityIso);
    else store.markUnread(id);
  }, []);

  const renameChat = useCallback((id: string, title: string) => {
    void renameTaskTitle(id, title).catch(() => {
      toast.error("Couldn't rename this chat. Try again.");
      // The write may still have landed; settle it like a failed archive.
      void useTaskStore
        .getState()
        .fetchTasks()
        .catch(() => {});
    });
  }, []);

  const readOnOpen = useCallback((id: string, activityIso: string | null) => {
    useInboxReadStore.getState().markRead(id, activityIso);
  }, []);

  return { archiveChat, toggleRead, renameChat, readOnOpen };
}
