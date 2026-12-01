import { type ReactElement, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { RunNowResult } from "@/api/scheduled-runs";
import { ScheduleCard } from "@/components/scheduled/ScheduleRow";
import { ExecutionStatusBadge } from "@/components/scheduled/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ChatSchedules } from "@/hooks/use-chat-schedules";
import { formatNextRun } from "@/lib/scheduled-runs-format";
import { useProjectStore } from "@/stores/project-store";

function reportRunNow(result: RunNowResult): void {
  if (result.status === "queued") toast.success("Run queued.");
  else if (result.status === "busy") toast.info("A run is already in progress.");
  else toast.info("This run was already queued.");
}

/**
 * What the chat's Scheduled row opens: the schedules that run in this chat, their latest runs, and a way
 * to the full /scheduled page, where a schedule is created (the link reads "Schedule a run" while the chat has none). Pause, Run now and Delete behave as on /scheduled: the server decides who may use them.
 */
export function ChatScheduledPanel({
  data,
  open,
  onNavigate,
}: {
  data: ChatSchedules;
  /** Reloads the runs each time the panel opens. */
  open: boolean;
  /** Closes the panel when the person follows the link out of the chat. */
  onNavigate: () => void;
}): ReactElement {
  const { schedules, executions, loading, error, loadExecutions } = data;
  const [busyId, setBusyId] = useState<string | null>(null);
  const titles = new Map(schedules.map((schedule) => [schedule.id, schedule.title]));
  const projects = useProjectStore((s) => s.projects);
  const projectNamesById = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);

  useEffect(() => {
    if (open) void loadExecutions();
  }, [open, loadExecutions]);

  const run = (id: string, action: () => Promise<unknown>, failure: string) => {
    setBusyId(id);
    void action()
      .catch((err: unknown) => toast.error(`${failure}: ${err instanceof Error ? err.message : "unknown error"}`))
      .finally(() => setBusyId(null));
  };

  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <section aria-label="Schedules" className="flex flex-col gap-2">
        {schedules.map((schedule) => (
          <ScheduleCard
            key={schedule.id}
            schedule={schedule}
            projectName={schedule.projectId ? (projectNamesById.get(schedule.projectId) ?? null) : null}
            busy={busyId === schedule.id}
            onPause={(id) => run(id, () => data.pause(id), "Pause failed")}
            onResume={(id) => run(id, () => data.resume(id), "Resume failed")}
            onRunNow={(id) => run(id, () => data.runNow(id).then(reportRunNow), "Run now failed")}
            onDelete={(id) => run(id, () => data.remove(id), "Delete failed")}
          />
        ))}
        {schedules.length === 0 ? (
          <div className="flex flex-col gap-1 rounded-lg border border-border px-3 py-6 text-center">
            <p className="font-medium text-foreground text-sm">No scheduled runs for this chat.</p>
            <p className="text-muted-foreground text-sm">
              Run a prompt on repeat, such as every morning or every week.
            </p>
          </div>
        ) : null}
      </section>
      {executions.length > 0 ? (
        <section aria-label="Recent runs" className="flex flex-col gap-1">
          <h3 className="px-1 font-medium text-muted-foreground text-xs">Recent runs</h3>
          <ul className="flex flex-col">
            {executions.map((execution) => (
              <li key={execution.id} className="flex items-center justify-between gap-3 px-1 py-1.5 text-sm">
                <span className="min-w-0 truncate text-foreground">
                  {titles.get(execution.scheduledRunId) ?? "Scheduled run"}
                  <span className="ml-2 text-muted-foreground tabular-nums">
                    {formatNextRun(execution.scheduledFor)}
                  </span>
                </span>
                <ExecutionStatusBadge status={execution.status} />
              </li>
            ))}
          </ul>
        </section>
      ) : loading ? (
        <p className="px-1 text-sm text-muted-foreground">Loading runs…</p>
      ) : null}
      {schedules.length === 0 ? (
        <Button asChild size="sm" className="self-center">
          <Link to="/scheduled" onClick={onNavigate}>
            Schedule a run
          </Link>
        </Button>
      ) : (
        <Link
          to="/scheduled"
          onClick={onNavigate}
          className="self-start px-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          Open all scheduled runs
        </Link>
      )}
    </div>
  );
}
