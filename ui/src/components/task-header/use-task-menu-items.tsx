import { CircleDot, ListX, UserRound } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { WorkItem } from "@/api/chat-v1-types";
import { AssigneePicker } from "@/components/project/assignee-picker/AssigneePicker";
import type { ChatMenuItem } from "@/components/task/chat-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui";
import { isPersonHeldTask } from "@/lib/human-archive";
import { STAGES, TASK_STAGE_LABELS, taskStageDotVariants, untrackTask } from "./TaskHeader";
import { useTaskAssignee } from "./use-task-assignee";
import { useTaskHeader } from "./use-task-header";

/**
 * A tracked chat's task controls as rows of the chat's More menu: the status (a choice of one), who
 * it is assigned to (opens the same picker the task card had) and Untrack. They replace the task
 * chip's card in the header; the chat has no task, no rows.
 * Render `dialog` once, inside the wrapper that holds the menu's button (`relative`): Untrack asks
 * there before it acts, and the assignee list hangs from the button.
 */
export function useTaskMenuItems(chatId: string): { items: ChatMenuItem[]; dialog: ReactElement | null } {
  const header = useTaskHeader(chatId);
  // The rows show the latest values, so choosing one after a conflict is the person's review: it overwrites.
  const state = {
    ...header,
    patch: (changes: Parameters<typeof header.patch>[0]) => {
      if (header.conflict) header.acknowledgeConflict();
      return header.patch(changes);
    },
  };
  const [untrackOpen, setUntrackOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const assignee = useTaskAssignee(state);
  const { detail } = state;
  if (!detail) return { items: [], dialog: null };
  const tracked = { detail, patch: state.patch, reload: state.reload };
  const stage = detail.workItem.stage;
  const locked = !state.canEdit || state.busy;
  const items: ChatMenuItem[] = [
    {
      key: "task-status",
      label: `Status: ${TASK_STAGE_LABELS[stage]}`,
      row: {
        label: "Status",
        value: TASK_STAGE_LABELS[stage],
        indicator: <span aria-hidden className={taskStageDotVariants({ stage })} />,
      },
      icon: CircleDot,
      disabled: !state.canEdit,
      onSelect: () => {},
      submenu: {
        title: "Status",
        value: stage,
        disabled: locked,
        options: STAGES.map((value) => ({
          value,
          label: TASK_STAGE_LABELS[value],
          indicator: <span aria-hidden className={taskStageDotVariants({ stage: value })} />,
        })),
        onChange: (value) => {
          if (value !== stage) void state.patch({ stage: value as WorkItem["stage"] });
        },
      },
    },
    {
      key: "task-assign",
      label: `Assign to: ${assignee.name}`,
      row: { label: "Assign to", value: assignee.name },
      icon: UserRound,
      disabled: locked,
      // The list opens once the menu has closed, so its search field keeps the focus it takes.
      afterClose: true,
      onSelect: () => setAssignOpen(true),
    },
    ...(state.canEdit && !isPersonHeldTask(detail.workItem)
      ? [
          {
            key: "task-untrack",
            label: "Untrack task",
            icon: ListX,
            disabled: state.busy,
            onSelect: () => setUntrackOpen(true),
          },
        ]
      : []),
  ];
  const dialog = (
    <>
      <AssigneePicker
        appearance="anchor"
        agentChoice="any"
        align="end"
        projectId={detail.workItem.projectId}
        value={assignee.value}
        disabled={locked}
        controlled={{ open: assignOpen, onOpenChange: setAssignOpen }}
        onChange={assignee.onChange}
      />
      <AlertDialog open={untrackOpen} onOpenChange={setUntrackOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Untrack this task?</AlertDialogTitle>
            <AlertDialogDescription>The chat stays in Recents. You can undo this change.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={state.busy} onClick={() => void untrackTask(tracked)}>
              Untrack task
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
  return { items, dialog };
}
