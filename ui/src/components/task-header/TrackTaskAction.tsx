import { cva } from "class-variance-authority";
import { Bot } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { WorkItem } from "@/api/chat-v1-types";
import { workItemsApi } from "@/api/work-items";
import { ChatPersonAvatar } from "@/components/project/generation-byline";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import { useTeammates } from "@/hooks/use-teammates";
import { getAgentProviderLabel } from "@/lib/agent-models";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { useProjectStore } from "@/stores/project-store";
import {
  TASK_STAGE_LABELS,
  TaskDetails,
  taskStageDotVariants,
  UNSENT_BRIEF_DOT_STAGE,
  type UnsentBriefStatus,
} from "./TaskHeader";
import { useTaskHeader } from "./use-task-header";

/** `fit` hides the chip's words while the enclosing `@container/chat-header` is under 48rem. */
const chipLabelVariants = cva("", {
  variants: { fit: { true: "hidden @3xl/chat-header:inline", false: "" } },
});

/** Who the task is on, as the chip names them. */
type TaskAssignee = { name: string; avatarUrl: string | null; icon: "agent" | "person" | "none" };

function useTaskChipAssignee(item: WorkItem | undefined): TaskAssignee {
  const person = item?.assigneeKind === "person" ? item.assigneeUserId : null;
  const roster = useTeammates(person ? (item?.projectId ?? null) : null);
  if (!item) return { name: "", avatarUrl: null, icon: "none" };
  if (item.assigneeKind === "agent")
    return {
      name: item.agentProvider ? getAgentProviderLabel(item.agentProvider) : "Agent",
      avatarUrl: null,
      icon: "agent",
    };
  if (person) {
    const mate = roster.teammates.find((m) => m.id === person);
    return {
      name: mate?.isViewer ? "You" : (mate?.name ?? "Teammate"),
      avatarUrl: mate?.avatarUrl ?? null,
      icon: "person",
    };
  }
  if (item.assigneeKind === "talent" || item.assigneeKind === "match")
    return { name: "Expert", avatarUrl: null, icon: "person" };
  // No one to picture: the chip names it in words only, never with a placeholder avatar.
  return { name: "Unassigned", avatarUrl: null, icon: "none" };
}

/**
 * Chat v1: a chat that is also a task says so once, in its header row —
 * "● Needs review · Task · Daria". Clicking it opens the task editor: a popover on
 * desktop, a drawer on a phone. Renders nothing when the chat is not a task. `compact` always
 * shows "● Task", `fit` shows it only while the header is narrow. `briefStatus` is an unsent Talent
 * brief's own status: the chip says it instead of the stage, which until sending only follows the
 * brief agent's chat (#5104).
 */
export function TaskChip({
  chatId,
  compact = false,
  fit = false,
  briefStatus = null,
}: {
  chatId: string;
  compact?: boolean;
  fit?: boolean;
  briefStatus?: UnsentBriefStatus | null;
}) {
  const state = useTaskHeader(chatId);
  const mobile = useMobileViewport();
  const [open, setOpen] = useState(false);
  const item = state.detail?.workItem;
  const assignee = useTaskChipAssignee(item);
  // useTaskHeader has no task with chat v1 off, so the chip stays hidden there.
  if (!item) return null;
  const stage = briefStatus ? briefStatus.label : TASK_STAGE_LABELS[item.stage];
  const dot = briefStatus ? UNSENT_BRIEF_DOT_STAGE[briefStatus.tone] : item.stage;
  const label = chipLabelVariants({ fit });
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      className="min-w-0 shrink-0 gap-1.5 text-muted-foreground phone:h-11"
      aria-label={`Task: ${stage}, ${assignee.name}. Open task details`}
      onClick={mobile ? () => setOpen(true) : undefined}
    >
      <span aria-hidden className={taskStageDotVariants({ stage: dot })} />
      {compact ? null : <span className={cn(label, "text-foreground")}>{stage}</span>}
      {compact ? (
        <span>Task</span>
      ) : (
        <span>
          <span className={label}>· </span>Task<span className={label}> ·</span>
        </span>
      )}
      {assignee.icon === "agent" ? <Bot aria-hidden /> : null}
      {assignee.icon === "person" ? <ChatPersonAvatar name={assignee.name} avatarUrl={assignee.avatarUrl} /> : null}
      {compact ? null : <span className={cn(label, "max-w-32 truncate")}>{assignee.name}</span>}
    </Button>
  );
  if (mobile)
    return (
      <>
        {trigger}
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerContent className="pb-[var(--app-inset-bottom)]">
            {/* The card names the task itself; the drawer keeps an accessible title only. */}
            <DrawerHeader className="sr-only">
              <DrawerTitle>Task</DrawerTitle>
            </DrawerHeader>
            <div className="overflow-y-auto px-4 pt-1 pb-4">
              <TaskDetails chatId={chatId} briefStatus={briefStatus} />
            </div>
          </DrawerContent>
        </Drawer>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        // A calm, slower open than the shared 100ms popover: a soft fade and lift from the chip.
        className="w-80 gap-0 rounded-2xl p-3 text-sm shadow-lg data-open:[--motion-duration:280ms] data-open:[--motion-ease:var(--ease-drawer)] data-closed:[--motion-duration:140ms]"
      >
        <TaskDetails chatId={chatId} briefStatus={briefStatus} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * "Track as task" as a chat-menu entry (DESIGN-DELTA §4.2 entry 3): the header keeps its row for
 * the chat's own controls. `track()` tracks at once when the chat has a project, otherwise it asks
 * for one in `TrackTaskDialog`.
 */
export function useTrackTask(chatId: string, projectId?: string | null, title?: string | null) {
  const enabled = useAuthStore((s) => isChatV1Enabled(s.user));
  const state = useTaskHeader(enabled ? chatId : "");
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const trackIn = async (target: string) => {
    setBusy(true);
    try {
      await workItemsApi.create({ chatId, projectId: target, ...(title?.trim() ? { title: title.trim() } : {}) });
      await state.reload();
      setChoosing(false);
      toast.success("Tracking this chat as a task");
    } catch {
      toast.error("Couldn't track chat as a task.");
    } finally {
      setBusy(false);
    }
  };
  return {
    available: enabled && !!chatId && !state.detail,
    /** The chat's task, once tracked: what a menu needs to act on it (archive). */
    detail: state.detail ?? null,
    busy,
    choosing,
    setChoosing,
    trackIn,
    track: () => (projectId ? void trackIn(projectId) : setChoosing(true)),
  };
}

export function TrackTaskDialog({
  track,
  projectId,
}: {
  track: ReturnType<typeof useTrackTask>;
  projectId?: string | null;
}) {
  const projects = useProjectStore((s) => s.projects);
  const [selected, setSelected] = useState(projectId ?? "");
  return (
    <Dialog open={track.choosing} onOpenChange={track.setChoosing}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Track as task</DialogTitle>
          <DialogDescription>Choose the project this task belongs to.</DialogDescription>
        </DialogHeader>
        <Select value={selected} onValueChange={setSelected}>
          <SelectTrigger className="w-full" aria-label="Task project">
            <SelectValue placeholder="Choose project" />
          </SelectTrigger>
          <SelectContent>
            {projects
              .filter((p) => p.currentUserCanEdit)
              .map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
        <DialogFooter>
          <Button disabled={!selected || track.busy} onClick={() => void track.trackIn(selected)}>
            Track as task
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
