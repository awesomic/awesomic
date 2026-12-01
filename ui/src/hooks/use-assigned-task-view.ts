// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { fetchTaskDetail, type TaskDetail, updateTaskStatusApi } from "../api/tasks";
import {
  type AssignedComposerMode,
  type AssignedTaskHeadlineParts,
  type AssignedTaskPeople,
  type AssignedTaskSource,
  assignedTaskHeadline,
  assignedTaskHeadlineParts,
  assignedTaskIsDone,
  assignedTaskMessageHint,
  assignedTaskMessagePlaceholder,
  canChangeAssignedTaskStatus,
  isAssignedTask,
  resolveAssignedComposerMode,
  resolveAssignedTaskPeople,
} from "../lib/assigned-task";

export interface AssignedTaskView {
  people: AssignedTaskPeople;
  /** "Assigned to Daria · from you". */
  headline: string;
  /** The header's names: full on desktop, first names for the phone's one line. */
  headlineParts: AssignedTaskHeadlineParts;
  compactHeadlineParts: AssignedTaskHeadlineParts;
  /** The assignee's job title, when the detail carries it. */
  assigneeTitle: string | null;
  done: boolean;
  /** Header badge: a person's task is Active or Done, never an agent's "Finished". */
  statusLabel: "Active" | "Done";
  canChangeStatus: boolean;
  statusBusy: boolean;
  setDone: (done: boolean) => void;
  composerMode: AssignedComposerMode;
  setComposerMode: (mode: AssignedComposerMode) => void;
  messagePlaceholder: string;
  messageHint: string;
}

/**
 * What the task page needs to show a task a person assigned as a person's task: who
 * is on it, the viewer's place on it, Active/Done with Mark done/Reopen, and the
 * composer's Message/Ask AI mode. Null for every other task.
 *
 * The list row knows only the assignee and the creator's name, and the store's
 * status is a display status that folds Active into "completed" once a turn
 * settles, so an assigned task reads its own detail for the job title, the
 * creator's face and the raw status. It reads it again when the row's status moves,
 * because a settling agent turn puts a Done task back to Active.
 */
export function useAssignedTaskView({
  taskId,
  task,
  directTaskDetail,
  viewerId,
}: {
  taskId: string;
  task: (AssignedTaskSource & { status?: string }) | null;
  directTaskDetail: TaskDetail | null;
  viewerId: string | null;
}): AssignedTaskView | null {
  const assigned = isAssignedTask(task) || isAssignedTask(directTaskDetail);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [statusOverride, setStatusOverride] = useState<string | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [requestedMode, setComposerMode] = useState<AssignedComposerMode>("message");
  const rowStatus = task?.status ?? null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: rowStatus is the refresh trigger, not read in the body
  useEffect(() => {
    if (!assigned) return;
    let cancelled = false;
    void fetchTaskDetail(taskId)
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        setStatusOverride(null);
      })
      .catch(() => {
        // The list row still draws the header; only the title line and the creator's face wait.
      });
    return () => {
      cancelled = true;
    };
  }, [assigned, rowStatus, taskId]);

  const people = useMemo(
    () => (assigned ? resolveAssignedTaskPeople([detail, directTaskDetail, task], viewerId) : null),
    [assigned, detail, directTaskDetail, task, viewerId],
  );
  const rawStatus = statusOverride ?? detail?.status ?? directTaskDetail?.status ?? null;
  const done = assignedTaskIsDone(rawStatus);

  const setDone = useCallback(
    (nextDone: boolean) => {
      const next = nextDone ? "completed" : "review";
      const previous = statusOverride;
      setStatusOverride(next);
      setStatusBusy(true);
      void updateTaskStatusApi(taskId, next)
        .then(() => {
          setDetail((current) => (current ? { ...current, status: next } : current));
          toast.success(nextDone ? "Marked as done" : "Reopened");
        })
        .catch((error: unknown) => {
          setStatusOverride(previous);
          toast.error(error instanceof Error && error.message ? error.message : "Couldn't update the task");
        })
        .finally(() => setStatusBusy(false));
    },
    [statusOverride, taskId],
  );

  return useMemo(() => {
    if (!people) return null;
    return {
      people,
      headline: assignedTaskHeadline(people, viewerId),
      headlineParts: assignedTaskHeadlineParts(people, viewerId),
      compactHeadlineParts: assignedTaskHeadlineParts(people, viewerId, true),
      assigneeTitle: people.assignee?.jobTitle?.trim() || null,
      done,
      statusLabel: done ? "Done" : "Active",
      canChangeStatus: canChangeAssignedTaskStatus(people),
      statusBusy,
      setDone,
      composerMode: resolveAssignedComposerMode(true, requestedMode),
      setComposerMode,
      messagePlaceholder: assignedTaskMessagePlaceholder(people),
      messageHint: assignedTaskMessageHint(people),
    };
  }, [done, people, requestedMode, setDone, statusBusy, viewerId]);
}
