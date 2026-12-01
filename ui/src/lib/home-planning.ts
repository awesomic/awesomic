/**
 * A My tasks card whose brief is being planned (AWE-246).
 *
 * The worker owns the card's sentence (`attentionReason`: "Waiting for your answers" or "Ready to
 * build"); this module only adds how far the questions have gone, and only while the planner is
 * waiting for answers and has asked something.
 */

import type { HomeTask } from "@/api/home";

export interface PlanningBadge {
  state: NonNullable<HomeTask["planning"]>["state"];
  label: string;
  progress: string | null;
}

export function planningBadge(task: Pick<HomeTask, "planning" | "attentionReason">): PlanningBadge | null {
  const { planning, attentionReason } = task;
  if (!planning || !attentionReason) return null;
  const noun = planning.asked === 1 ? "question" : "questions";
  return {
    state: planning.state,
    label: attentionReason,
    progress:
      planning.state === "waiting" && planning.asked > 0
        ? `${planning.answered} of ${planning.asked} ${noun} answered`
        : null,
  };
}
