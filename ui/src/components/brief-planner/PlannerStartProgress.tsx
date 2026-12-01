import { type ReactElement, useEffect, useState } from "react";
import { usePlannerStartStore } from "@/stores/planner-start-store";
import { PlanningLine } from "./PlanningLine";

/** A start that answers this fast (the planner off, a skip) never flashes the line. */
const SHOW_AFTER_MS = 400;

/**
 * The planner reading a new task's first message (#4710), on the New chat page
 * where it was sent: the request as typed and the planning line, fed by the
 * start's event stream, until the task opens.
 */
export function PlannerStartProgress(): ReactElement | null {
  const run = usePlannerStartStore((state) => state.run);
  const running = run !== null;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    setShown(false);
    if (!running) return;
    const timer = window.setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [running]);
  if (!run || !(shown || run.thinking || run.writing)) return null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
      <p className="line-clamp-2 text-sm text-foreground">{run.prompt}</p>
      <PlanningLine running={run} decision={null} />
    </div>
  );
}
