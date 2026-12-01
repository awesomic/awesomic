import type { ReactElement } from "react";
import type { BriefPlan } from "@/api/brief-planner";
import { Badge, Button, Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui";
import { briefFacts } from "@/lib/brief-planner/plan";
import { ColorSwatches } from "./ColorSwatches";
import { BRIEF_COPY } from "./copy";

/**
 * Your brief (#4710): the deliverable and the answers, the planner's reading,
 * and "The plan" it will follow. Build it starts exactly one execution (the
 * hook and the server both guard it); Adjust answers reopens the questions with
 * the answers kept. Nothing runs until the person chooses.
 */
export function PlannerBriefCard({
  plan,
  skipped,
  busy,
  onBuild,
  onAdjust,
}: {
  plan: BriefPlan;
  /** The person pressed Skip questions: the brief builds from the request as written. */
  skipped: boolean;
  busy: boolean;
  onBuild: () => void;
  onAdjust: () => void;
}): ReactElement {
  const building = plan.status === "building";
  const facts = skipped ? briefFacts({ ...plan, rounds: [] }) : briefFacts(plan);
  const steps = plan.planner?.planSteps ?? [];
  const canAdjust = !building && plan.rounds.some((round) => round.questions.length > 0);
  const summary = plan.summary?.trim();

  return (
    <Card size="sm" aria-label={BRIEF_COPY.yourBrief}>
      <CardHeader className="flex flex-row items-center gap-2">
        <CardTitle>{BRIEF_COPY.yourBrief}</CardTitle>
        <Badge variant={skipped ? "neutral" : "success"}>
          {skipped ? BRIEF_COPY.briefSkipped : BRIEF_COPY.briefReady}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <p className="text-foreground">{skipped ? BRIEF_COPY.briefSkippedIntro : BRIEF_COPY.briefIntro}</p>
        {summary ? <p className="text-muted-foreground">{summary}</p> : null}
        {facts.length > 0 ? (
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5">
            {facts.map((fact) => (
              <div key={fact.key} className="contents">
                <dt className="text-muted-foreground">{fact.label}</dt>
                <dd className="flex flex-col gap-1 break-words text-foreground">
                  <span>{fact.value}</span>
                  <ColorSwatches colors={fact.colors ?? []} label={BRIEF_COPY.proposedColors} size="sm" />
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {steps.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{BRIEF_COPY.thePlan}</p>
            <ol className="ml-5 flex list-decimal flex-col gap-1 marker:text-muted-foreground">
              {steps.map((step, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, ordered list; a step may repeat in an older row.
                <li key={`${index}:${step}`}>{step}</li>
              ))}
            </ol>
          </div>
        ) : null}
      </CardContent>
      <CardFooter className="flex flex-wrap items-center gap-2">
        {building ? (
          <>
            <p className="w-full text-sm text-muted-foreground">{BRIEF_COPY.building}</p>
            <Button type="button" disabled={busy} className="phone:flex-1" onClick={onBuild}>
              {BRIEF_COPY.buildAgain}
            </Button>
          </>
        ) : (
          <>
            <Button type="button" disabled={busy} className="phone:flex-1" onClick={onBuild}>
              {BRIEF_COPY.buildIt}
            </Button>
            {canAdjust || skipped ? (
              <Button type="button" variant="outline" disabled={busy} className="phone:flex-1" onClick={onAdjust}>
                {BRIEF_COPY.adjustAnswers}
              </Button>
            ) : null}
            <span className="ml-auto text-xs text-muted-foreground phone:w-full phone:text-center">
              {busy ? BRIEF_COPY.buildStarted : BRIEF_COPY.nothingRuns}
            </span>
          </>
        )}
      </CardFooter>
    </Card>
  );
}
