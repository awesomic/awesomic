import { MoreHorizontal, Pause, Play, PlayCircle, Trash2 } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { Schedule } from "@/api/scheduled-runs";
import { MoreHorizontalIcon } from "@/components/maia/hugeicons";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ScopedIcon,
} from "@/components/ui";
import { formatModelEffort, formatNextRun, formatScheduleDay, recurrenceToHuman } from "@/lib/scheduled-runs-format";
import { TABLET_TOUCH_ICON_BUTTON } from "@/lib/tablet-touch";
import { ScheduleStatusBadge } from "./StatusBadge";

export interface ScheduleRowProps {
  schedule: Schedule;
  projectName: string | null;
  busy: boolean;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onRunNow: (id: string) => void;
  onDelete: (id: string) => void;
}

export function ScheduleRow({
  schedule,
  projectName,
  busy,
  onPause,
  onResume,
  onRunNow,
  onDelete,
}: ScheduleRowProps): ReactElement {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const isPaused = schedule.status === "paused";

  return (
    <tr className="border-b border-border last:border-b-0">
      <td className="px-3 py-2.5 text-foreground">{schedule.title}</td>
      <td className="px-3 py-2.5 text-muted-foreground">{projectName ?? "—"}</td>
      <td className="px-3 py-2.5 text-muted-foreground">{recurrenceToHuman(schedule.recurrence)}</td>
      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-xs text-muted-foreground">
        {formatModelEffort(schedule)}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground tabular-nums">
        {formatNextRun(schedule.nextRunAt)}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground tabular-nums">
        {formatNextRun(schedule.lastRunAt)}
      </td>
      <td className="px-3 py-2.5">
        <ScheduleStatusBadge status={schedule.status} />
      </td>
      <td className="px-3 py-2.5 text-muted-foreground tabular-nums">{schedule.runCount}</td>
      <td className="px-3 py-2.5">
        <div className="flex items-center justify-end gap-1">
          {isPaused ? (
            <Button
              variant="ghost"
              size="icon-sm"
              className={TABLET_TOUCH_ICON_BUTTON}
              disabled={busy}
              onClick={() => onResume(schedule.id)}
              aria-label={`Resume ${schedule.title}`}
            >
              <Play className="size-3.5" />
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="icon-sm"
              className={TABLET_TOUCH_ICON_BUTTON}
              disabled={busy}
              onClick={() => onPause(schedule.id)}
              aria-label={`Pause ${schedule.title}`}
            >
              <Pause className="size-3.5" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className={TABLET_TOUCH_ICON_BUTTON}
            disabled={busy}
            onClick={() => onRunNow(schedule.id)}
            aria-label={`Run ${schedule.title} now`}
          >
            <PlayCircle className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={TABLET_TOUCH_ICON_BUTTON}
            disabled={busy}
            onClick={() => setConfirmOpen(true)}
            aria-label={`Delete ${schedule.title}`}
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title="Delete scheduled run?"
          description={`"${schedule.title}" and its run history will be removed. This cannot be undone.`}
          confirmLabel="Delete"
          destructive
          onConfirm={() => onDelete(schedule.id)}
        />
      </td>
    </tr>
  );
}

/** Pause or Resume, Run now and Delete (behind the same confirm as the table row) in one "…" menu. */
function ScheduleActionsMenu({
  schedule,
  busy,
  onPause,
  onResume,
  onRunNow,
  onDelete,
}: Omit<ScheduleRowProps, "projectName">): ReactElement {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const isPaused = schedule.status === "paused";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className={TABLET_TOUCH_ICON_BUTTON}
            disabled={busy}
            aria-label={`${schedule.title} actions`}
          >
            <ScopedIcon lucide={MoreHorizontal} hugeicons={MoreHorizontalIcon} className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {isPaused ? (
            <DropdownMenuItem onSelect={() => onResume(schedule.id)}>
              <Play />
              Resume
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => onPause(schedule.id)}>
              <Pause />
              Pause
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => onRunNow(schedule.id)}>
            <PlayCircle />
            Run now
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmOpen(true)}>
            <Trash2 />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Delete scheduled run?"
        description={`"${schedule.title}" and its run history will be removed. This cannot be undone.`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => onDelete(schedule.id)}
      />
    </>
  );
}

/** Phone: one compact card per schedule — title, status and "…", cadence · project, then next run and run count. */
export function ScheduleCard({ schedule, projectName, ...actions }: ScheduleRowProps): ReactElement {
  return (
    <article className="min-w-0 rounded-2xl bg-card px-4 py-3 ring-1 ring-foreground/10">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate font-medium text-foreground">{schedule.title}</h3>
        <ScheduleStatusBadge status={schedule.status} />
        {/* Pull the "…" button's padding into the card edge so its dots align with the text below. */}
        <div className="-mr-2">
          <ScheduleActionsMenu schedule={schedule} {...actions} />
        </div>
      </div>
      <p className="truncate text-sm text-muted-foreground">
        {recurrenceToHuman(schedule.recurrence)} · {projectName ?? "Team-wide"}
      </p>
      <div className="mt-3 flex items-baseline justify-between gap-3 border-t pt-2.5 text-sm text-muted-foreground">
        <span>
          Next <span className="text-foreground tabular-nums">{formatScheduleDay(schedule.nextRunAt)}</span>
        </span>
        <span className="tabular-nums">
          <span className="text-foreground">{schedule.runCount}</span> {schedule.runCount === 1 ? "run" : "runs"}
        </span>
      </div>
    </article>
  );
}
