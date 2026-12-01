import { ChevronDown, ExternalLink, MoreHorizontal } from "lucide-react";
import type { ReactElement } from "react";
import { Link } from "react-router-dom";
import type { Schedule, ScheduleExecution } from "@/api/scheduled-runs";
import { ArrowDown01Icon, ArrowUpRight01Icon, MoreHorizontalIcon } from "@/components/maia/hugeicons";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ScopedIcon,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { formatExecutionLog } from "@/lib/scheduled-runs-format";
import { TABLET_TOUCH_ICON_BUTTON } from "@/lib/tablet-touch";

/** Same rule as before the redesign: a log exists when there is an error, a prompt or a model to show. */
export function executionHasLog(execution: ScheduleExecution, schedule: Schedule | undefined): boolean {
  return Boolean(execution.error || schedule?.prompt || execution.model);
}

export function ExecutionLog({
  execution,
  schedule,
}: {
  execution: ScheduleExecution;
  schedule: Schedule | undefined;
}) {
  return (
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-xl bg-muted/60 p-3 font-mono text-xs leading-5 text-foreground">
      {formatExecutionLog(execution, schedule)}
    </pre>
  );
}

interface ExecutionActionProps {
  execution: ScheduleExecution;
  /** Names the run for screen readers (its schedule's title), so a list of runs doesn't read as identical buttons. */
  runLabel: string;
  canLog: boolean;
  logOpen: boolean;
  onToggleLog: () => void;
}

/** Open chat + log as two quiet icon buttons (desktop and tablet rows). */
export function ExecutionActions({
  execution,
  runLabel,
  canLog,
  logOpen,
  onToggleLog,
}: ExecutionActionProps): ReactElement {
  return (
    <div className="flex items-center justify-end gap-1">
      {execution.taskId ? (
        <Button asChild variant="ghost" size="icon-sm" className={TABLET_TOUCH_ICON_BUTTON}>
          <Link to={`/tasks/${execution.taskId}`} aria-label={`Open chat for ${runLabel}`} title="Open chat">
            <ScopedIcon lucide={ExternalLink} hugeicons={ArrowUpRight01Icon} className="size-4" />
          </Link>
        </Button>
      ) : null}
      {canLog ? (
        <Button
          variant={logOpen ? "secondary" : "ghost"}
          size="icon-sm"
          className={TABLET_TOUCH_ICON_BUTTON}
          onClick={onToggleLog}
          aria-expanded={logOpen}
          aria-label={`${logOpen ? "Hide" : "View"} log for ${runLabel}`}
          title={logOpen ? "Hide log" : "View log"}
        >
          <ScopedIcon
            lucide={ChevronDown}
            hugeicons={ArrowDown01Icon}
            className={cn(
              "size-4 transition-transform duration-200 motion-reduce:transition-none",
              logOpen && "rotate-180",
            )}
          />
        </Button>
      ) : null}
    </div>
  );
}

/** The same two actions behind one "…" menu (phone rows). */
export function ExecutionActionsMenu({
  execution,
  runLabel,
  canLog,
  logOpen,
  onToggleLog,
}: ExecutionActionProps): ReactElement | null {
  if (!execution.taskId && !canLog) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className={TABLET_TOUCH_ICON_BUTTON}
          aria-label={`${runLabel} run actions`}
        >
          <ScopedIcon lucide={MoreHorizontal} hugeicons={MoreHorizontalIcon} className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {execution.taskId ? (
          <DropdownMenuItem asChild>
            <Link to={`/tasks/${execution.taskId}`}>
              <ScopedIcon lucide={ExternalLink} hugeicons={ArrowUpRight01Icon} />
              Open chat
            </Link>
          </DropdownMenuItem>
        ) : null}
        {canLog ? (
          <DropdownMenuItem onSelect={onToggleLog}>
            <ScopedIcon lucide={ChevronDown} hugeicons={ArrowDown01Icon} className={cn(logOpen && "rotate-180")} />
            {logOpen ? "Hide log" : "View log"}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
