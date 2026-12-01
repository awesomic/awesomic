/**
 * Planner: the only import point of this module (see MODULE.md).
 */

export { type PlanRoundResult, planRound } from "./application/plan-round.ts";
export {
  type PlannerDecisionView,
  readPlannerCategory,
  readPlannerDecision,
} from "./application/read-planner-decision.ts";
export {
  type PlannerMetrics,
  type PlannerMetricsDay,
  type PlannerMetricsTotals,
  readPlannerMetrics,
} from "./application/read-planner-metrics.ts";
export { recordPlanDecision } from "./application/record-plan-decision.ts";
export { type PlannerCatalog, taskTypeLabel } from "./domain/catalog.ts";
export {
  isPlannerFailureReason,
  PLANNER_CALL_CANCELLED,
  PLANNER_FAILURE_MESSAGES,
  PLANNER_FAILURE_REASONS,
  type PlannerCallEnd,
  type PlannerFailureReason,
  type PlanRoundRecord,
} from "./domain/decision.ts";
export {
  PLANNER_CATEGORIES,
  PLANNER_CATEGORY_IDS,
  type PlannerCategory,
} from "./domain/personas.ts";
export { MAX_PLAN_ROUNDS, summaryFromPrompt } from "./domain/rules.ts";
export {
  createAnthropicPlannerModel,
  PLANNER_MODEL,
  type PlannerModel,
  type PlannerModelOutcome,
  type PlannerProgress,
  type PlannerProgressListener,
} from "./infra/anthropic-planner-model.ts";
export { toStoredBrand } from "./infra/brief-plan-codec.ts";
export {
  BriefPlanConflictError,
  changeBriefBrand,
  insertBriefPlan,
  landBriefBrandLookup,
  readBriefPlan,
  readBriefPlansByStatus,
  saveBriefBrand,
  saveBriefPlan,
} from "./infra/brief-plan-repository.ts";
export { countPlanAdjustment, countPlanDecisionCalls } from "./infra/plan-decision-repository.ts";
export {
  claimPlannerCall,
  PLANNER_CLAIM_LEASE_MS,
  plannerCallClaimed,
  releasePlannerCall,
} from "./infra/planner-claim-repository.ts";
export { createPlannerModel } from "./infra/planner-model.ts";
export type { PlannerPrompt } from "./infra/planner-prompt.ts";
// The eval script (`scripts/planner-eval.ts`) sends the same prompt to a local model and parses its reply the same way.
export { PLANNER_REPLY_SCHEMA, parsePlannerReply } from "./infra/planner-reply.ts";
