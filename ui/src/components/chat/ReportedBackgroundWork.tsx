import { type ReactElement, useEffect, useState } from "react";
import {
  backgroundWorkStoppedNote,
  formatReportedBackgroundWorkAge,
  type ReportedBackgroundWork as ReportedBackgroundWorkModel,
} from "../../lib/reported-background-work";

const AGE_TICK_MS = 60_000;

export function ReportedBackgroundWork({ work }: { work: ReportedBackgroundWorkModel }): ReactElement | null {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (work.activeTasks.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), AGE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [work.activeTasks.length]);

  if (work.activeTasks.length === 0 && work.stoppedAtTurnEnd === null) return null;

  return (
    <div className="mt-2 min-w-0 space-y-2">
      {work.activeTasks.map((task) => (
        <div key={task.subagentId} className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <p className="break-words text-sm font-medium text-foreground">{task.description}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            No completion reported · {formatReportedBackgroundWorkAge(task.startedAt, nowMs)}
          </p>
        </div>
      ))}
      {work.stoppedAtTurnEnd ? (
        <p className="text-sm text-muted-foreground" role="status">
          {backgroundWorkStoppedNote(work.stoppedAtTurnEnd)}
        </p>
      ) : null}
    </div>
  );
}
