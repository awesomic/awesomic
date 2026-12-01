import type { ReactElement } from "react";
import type { Schedule } from "@/api/scheduled-runs";
import { ScheduleCard, ScheduleRow } from "./ScheduleRow";

interface SchedulesTableProps {
  schedules: readonly Schedule[];
  projectNamesById: ReadonlyMap<string, string>;
  busyId: string | null;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onRunNow: (id: string) => void;
  onDelete: (id: string) => void;
}

export function SchedulesTable({
  schedules,
  projectNamesById,
  busyId,
  onPause,
  onResume,
  onRunNow,
  onDelete,
}: SchedulesTableProps): ReactElement {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-lg font-medium text-foreground phone:text-base phone:font-semibold">Schedules</h2>
        {schedules.length > 0 ? (
          <span className="text-sm text-muted-foreground tabular-nums not-phone:hidden">{schedules.length}</span>
        ) : null}
      </div>
      <div className="grid gap-2 not-phone:hidden">
        {schedules.map((schedule) => (
          <ScheduleCard
            key={schedule.id}
            schedule={schedule}
            projectName={schedule.projectId ? (projectNamesById.get(schedule.projectId) ?? null) : null}
            busy={busyId === schedule.id}
            onPause={onPause}
            onResume={onResume}
            onRunNow={onRunNow}
            onDelete={onDelete}
          />
        ))}
        {schedules.length === 0 && (
          <div className="rounded-2xl px-4 py-8 text-center text-sm text-muted-foreground ring-1 ring-foreground/10">
            No schedules yet.
          </div>
        )}
      </div>
      <div className="hidden overflow-x-auto rounded-lg border border-border not-phone:block">
        <table className="w-full min-w-max text-sm">
          <thead>
            <tr className="border-b border-border text-left text-muted-foreground">
              <th className="px-3 py-2 font-medium">Title</th>
              <th className="px-3 py-2 font-medium">Project</th>
              <th className="px-3 py-2 font-medium">Cadence</th>
              <th className="px-3 py-2 font-medium">Model</th>
              <th className="px-3 py-2 font-medium">Next run</th>
              <th className="px-3 py-2 font-medium">Last run</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Runs</th>
              <th className="px-3 py-2 font-medium" />
            </tr>
          </thead>
          <tbody>
            {schedules.map((schedule) => (
              <ScheduleRow
                key={schedule.id}
                schedule={schedule}
                projectName={schedule.projectId ? (projectNamesById.get(schedule.projectId) ?? null) : null}
                busy={busyId === schedule.id}
                onPause={onPause}
                onResume={onResume}
                onRunNow={onRunNow}
                onDelete={onDelete}
              />
            ))}
            {schedules.length === 0 && (
              <tr>
                <td colSpan={9} className="px-3 py-8 text-center text-muted-foreground">
                  No schedules yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
