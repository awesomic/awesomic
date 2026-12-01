import { Check, LoaderCircle } from "lucide-react";
import type { ReactElement } from "react";
import type { PlannerDecision } from "@/api/brief-planner";
import { Badge } from "@/components/ui";
import { plannedLine } from "@/lib/brief-planner/plan";
import { BRIEF_COPY } from "./copy";

/** How much of the model's thinking the line keeps on screen: the newest part. */
const THINKING_TAIL_CHARS = 280;

function Step({ done, label }: { done: boolean; label: string }): ReactElement {
  return (
    <div className={done ? "flex items-center gap-2 text-foreground" : "flex items-center gap-2 text-muted-foreground"}>
      {done ? (
        <Check aria-hidden="true" className="size-3.5 text-success" />
      ) : (
        <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
      )}
      <span>{label}</span>
    </div>
  );
}

/**
 * The planning line (#4710). While the planner works: "Reading your request",
 * then "Writing the plan", with the model's summarized thinking as it arrives.
 * Once it has decided: "Planned in 1.9s · 2 questions · Landing page".
 */
export function PlanningLine({
  running,
  decision,
}: {
  running: { thinking: string; writing: boolean } | null;
  decision: PlannerDecision | null;
}): ReactElement | null {
  if (running) {
    const thinking = running.thinking.trim();
    const tail = thinking.length > THINKING_TAIL_CHARS ? `…${thinking.slice(-THINKING_TAIL_CHARS)}` : thinking;
    return (
      <div role="status" aria-live="polite" className="flex flex-col gap-1.5 text-sm">
        <Step done={running.writing} label={BRIEF_COPY.reading} />
        {running.writing ? <Step done={false} label={BRIEF_COPY.writingPlan} /> : null}
        {tail ? (
          <p className="ml-5.5 border-l border-border pl-3 text-xs text-muted-foreground italic">{tail}</p>
        ) : null}
      </div>
    );
  }
  if (!decision) return null;
  const line = plannedLine(decision);
  return (
    <div className="inline-flex w-fit flex-wrap items-center gap-2 rounded-full border border-border bg-background px-3 py-1 text-sm text-muted-foreground">
      <Check aria-hidden="true" className="size-3.5 text-success" />
      <span>
        <span className="font-medium text-foreground">{BRIEF_COPY.planned}</span> in {line.seconds} · {line.questions}
      </span>
      {line.taskType ? <Badge variant="neutral">{line.taskType}</Badge> : null}
    </div>
  );
}
