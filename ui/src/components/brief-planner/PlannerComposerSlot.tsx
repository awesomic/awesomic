import type { ReactElement, ReactNode } from "react";
import type { BriefPlannerController } from "@/hooks/use-brief-planner";
import {
  type BriefSelection,
  cardQuestions,
  roundAnswersFromCard,
  savedSelections,
  siteName,
  siteSummary,
} from "@/lib/brief-planner/plan";
import { usePlannerViewStore } from "@/stores/planner-view-store";
import { PlannerQuestionCard } from "./PlannerQuestionCard";

/**
 * The composer's place while the planner asks (#4710): the question card
 * stands in for the composer while a round is open, or while the person
 * adjusts a Ready brief's answers. Every other time it is the composer itself.
 */
export function PlannerComposerSlot({
  controller,
  taskId,
  children,
}: {
  controller: BriefPlannerController;
  taskId: string | null;
  children: ReactNode;
}): ReactElement {
  const { skippedTaskId, adjustingTaskId, skip, stopAdjusting } = usePlannerViewStore();
  const { plan } = controller;
  const adjusting = plan !== null && plan.status === "ready" && adjustingTaskId === taskId;
  const asking = plan !== null && plan.status === "planning" && skippedTaskId !== taskId;
  // With the planner switched off nothing is asked any more: the composer is back (it still takes notes).
  // The talent's read-only copy asks nothing: the composer stays theirs.
  if (!plan || plan.readOnly || !taskId || controller.plannerOff || (!asking && !adjusting)) return <>{children}</>;

  const mode = adjusting ? "adjust" : "planning";
  const items = cardQuestions(plan, mode);
  if (items.length === 0) return <>{children}</>;

  async function done(selections: Record<string, BriefSelection>): Promise<void> {
    if (!plan) return;
    if (mode === "planning") {
      await controller.answer(roundAnswersFromCard(items, selections, plan.rounds.length));
      return;
    }
    const rounds = [...new Set(items.map((item) => item.round))].map((round) => ({
      round,
      answers: roundAnswersFromCard(items, selections, round),
    }));
    if (await controller.adjust(rounds)) stopAdjusting();
  }

  return (
    <div className="px-1 pb-1">
      <PlannerQuestionCard
        // A new round, or reopening the questions, starts the card over.
        key={`${mode}:${plan.rounds.length}`}
        items={items}
        // The answers already saved: Adjust reopens every round as it was, and an
        // open round the person answered before leaving (a reload while the
        // follow-up was planned) comes back with its answers.
        initial={savedSelections(plan)}
        taskTypeLabel={plan.planner?.taskTypeLabel ?? null}
        busy={controller.busy}
        siteSummary={siteSummary(plan)}
        siteName={siteName(plan)}
        onDone={(selections) => void done(selections)}
        onSkip={() => (mode === "adjust" ? stopAdjusting() : skip(taskId))}
      />
    </div>
  );
}
