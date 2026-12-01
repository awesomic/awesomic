import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { archiveHumanTask, unarchiveHumanTask } from "@/api/human-task";
import { displayPaths } from "@/lib/display-paths";
import { announceHomeBoardStale } from "@/lib/home-board-stale";

/** Long enough to read the toast and reach Undo; Sonner's 4 s default closed first in QA. */
const UNDO_WINDOW_MS = 8000;

export interface ArchiveHumanTaskOptions {
  /** Runs before the request, so the card leaves at once. */
  onArchiving?: (taskId: string) => void;
  /** The archive landed: the caller re-reads anything paged around the removed task. */
  onArchived?: (taskId: string) => void;
  /** The archive failed or was undone: the caller shows the task again. */
  onRestore?: (taskId: string) => void;
}

/**
 * Archive a person's task (Talent or a teammate's) with an Undo toast. Callbacks live on the mutations, not on `mutate()`,
 * because Undo is clicked after the card or task page that archived it has unmounted.
 */
export function useArchiveHumanTask({ onArchiving, onArchived, onRestore }: ArchiveHumanTaskOptions = {}) {
  const unarchive = useMutation({
    mutationFn: (taskId: string) => unarchiveHumanTask(taskId),
    onSuccess: (_data, taskId) => {
      onRestore?.(taskId);
      // Undo can run after the page that archived has gone (a chat page that went to My tasks).
      announceHomeBoardStale();
    },
    onError: () => toast.error("Couldn't restore the task. Try again."),
  });
  const archive = useMutation({
    mutationFn: (task: { id: string; title: string }) => archiveHumanTask(task.id),
    onMutate: (task) => onArchiving?.(task.id),
    onSuccess: (_data, task) => {
      onArchived?.(task.id);
      toast.success(`Archived “${displayPaths(task.title)}”`, {
        action: { label: "Undo", onClick: () => unarchive.mutate(task.id) },
        duration: UNDO_WINDOW_MS,
      });
    },
    onError: (_error, task) => {
      onRestore?.(task.id);
      toast.error("Couldn't archive the task. Try again.");
    },
  });
  return { archive: archive.mutate, archiving: archive.isPending };
}
