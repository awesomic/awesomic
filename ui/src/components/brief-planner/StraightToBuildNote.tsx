import { ChevronDown } from "lucide-react";
import type { ReactElement } from "react";
import type { PlannerDecision } from "@/api/brief-planner";
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui";
import { BRIEF_COPY } from "./copy";
import { PlanningLine } from "./PlanningLine";

/**
 * A request the planner judged complete went straight to build (#4710): the
 * planning line, the sentence that says so, and the plan it follows, folded.
 */
export function StraightToBuildNote({ decision }: { decision: PlannerDecision }): ReactElement {
  return (
    <section
      aria-label={BRIEF_COPY.planning}
      className="mx-auto flex w-full flex-col gap-2 px-3 pt-4 not-phone:max-w-3xl"
    >
      <PlanningLine running={null} decision={decision} />
      <p className="text-sm text-foreground">{BRIEF_COPY.straightToBuild}</p>
      {decision.planSteps.length > 0 ? (
        <Collapsible className="rounded-lg border border-dashed border-border px-3 py-2">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="sm" className="group -ml-2 text-muted-foreground">
              {BRIEF_COPY.seeThePlan}
              <ChevronDown aria-hidden="true" className="transition-transform group-data-[state=open]:rotate-180" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ol className="ml-5 flex list-decimal flex-col gap-1 pb-1 text-sm marker:text-muted-foreground">
              {decision.planSteps.map((step, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, ordered list; a step may repeat in an older row.
                <li key={`${index}:${step}`}>{step}</li>
              ))}
            </ol>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </section>
  );
}
