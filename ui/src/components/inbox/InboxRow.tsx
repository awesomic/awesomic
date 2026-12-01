import type { KeyboardEvent, MouseEvent } from "react";
import { formatRelativeDate } from "@/components/project/GenerationCard";
import { Badge } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { TASK_DISPLAY_STATUS, type TaskDisplayStatus } from "@/lib/status";
import type { InboxTaskView } from "./inbox-helpers";

interface InboxRowProps {
  task: InboxTaskView;
  unread: boolean;
  selected: boolean;
  compact?: boolean;
  onOpen: (taskId: string) => void;
  onToggleRead: (task: InboxTaskView) => void;
}

const STATUS_LABELS: Record<TaskDisplayStatus, string> = {
  draft: "Draft",
  accepted: "Accepted",
  queued: "Queued",
  running: "Running",
  compacting: "Compacting",
  waiting_review: "Waiting review",
  review: "Review",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

export function InboxRow({ task, unread, selected, compact = false, onOpen, onToggleRead }: InboxRowProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen(task.id);
    }
  };

  const handleToggle = (event: MouseEvent) => {
    event.stopPropagation();
    onToggleRead(task);
  };

  return (
    <li>
      {/* div[role=button] (not <button>) so the inner mark-read/unread toggle stays a valid nested button. */}
      <div
        role="button"
        tabIndex={0}
        aria-current={selected ? "true" : undefined}
        onClick={() => onOpen(task.id)}
        onKeyDown={handleKeyDown}
        className={cn(
          "group flex w-full cursor-pointer items-start gap-2.5 border-l-2 py-2.5 text-left outline-none transition-colors",
          compact ? "px-4" : "px-6 sm:px-10",
          "focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          selected ? "border-l-primary bg-muted" : "border-l-transparent hover:bg-muted/60",
        )}
      >
        <button
          type="button"
          onClick={handleToggle}
          aria-label={unread ? "Mark as read" : "Mark as unread"}
          title={unread ? "Mark as read" : "Mark as unread"}
          className="mt-1 flex size-4 shrink-0 items-center justify-center rounded-full"
        >
          <span
            className={cn(
              "size-2 rounded-full transition-colors",
              unread ? "bg-primary" : "border border-muted-foreground/40 group-hover:border-muted-foreground",
            )}
            aria-hidden="true"
          />
        </button>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-sm",
                unread ? "font-semibold text-foreground" : "font-normal text-foreground/75",
              )}
            >
              {task.displayTitle}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <Badge variant={statusVariant(task.status)}>{STATUS_LABELS[task.status]}</Badge>
              <span className="text-xs font-normal text-muted-foreground">{formatRelativeDate(task.activityAt)}</span>
            </span>
          </div>

          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "line-clamp-1 min-w-0 flex-1 text-xs leading-5",
                unread ? "text-muted-foreground" : "text-muted-foreground/70",
              )}
            >
              {task.brief}
            </span>
            {(task.hasMultiPage || task.hasVariations) && (
              <span className="flex shrink-0 items-center gap-1">
                {task.hasMultiPage && <Badge variant="outline">Multi-page</Badge>}
                {task.hasVariations && <Badge variant="secondary">Variants</Badge>}
              </span>
            )}
          </div>

          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground/55">
            <span className="truncate">{task.projectName}</span>
            {task.creatorName && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{task.creatorName}</span>
              </>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}

function statusVariant(status: TaskDisplayStatus): "secondary" | "outline" | "destructive" | "success" {
  if (status === TASK_DISPLAY_STATUS.FAILED) return "destructive";
  if (status === TASK_DISPLAY_STATUS.COMPLETED) return "success";
  if (status === TASK_DISPLAY_STATUS.RUNNING || status === TASK_DISPLAY_STATUS.COMPACTING) return "secondary";
  if (status === TASK_DISPLAY_STATUS.WAITING_REVIEW || status === TASK_DISPLAY_STATUS.REVIEW) return "secondary";
  if (status === TASK_DISPLAY_STATUS.ACCEPTED || status === TASK_DISPLAY_STATUS.QUEUED) return "outline";
  return "outline";
}
