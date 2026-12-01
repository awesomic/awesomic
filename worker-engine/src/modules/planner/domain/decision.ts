/**
 * The planner's decision for one round, as it is recorded (#4715).
 *
 * Every first message the planner reads gets one decision; a follow-up round,
 * and a retry of a round that failed, add their own entry. The record is what
 * the Admin metrics (#4717) read — questions asked and the layer that produced
 * each, the task type, straight-to-build or not, how long the model took, why
 * a round failed — and what the planner cost Awesomic: every call's tokens and
 * estimated cost. Customers are never charged for the planner.
 */

import type { PlannerCategory, PlannerPersona } from "./personas.ts";

/** Which layer produced a question: the base questions, or the design task type's hints. */
export const PLANNER_LAYERS = ["base", "task_type"] as const;
export type PlannerLayer = (typeof PLANNER_LAYERS)[number];

/**
 * How a round ended:
 *   - `questions`: the person is asked the round's questions;
 *   - `complete`: nothing is missing — on the first message this is "straight to build";
 *   - `failed`: the model call failed or its reply could not be used. Nothing
 *     builds: the person sees why and chooses to retry or to build from the
 *     request as written.
 */
export const PLAN_ROUND_OUTCOMES = ["questions", "complete", "failed"] as const;
export type PlanRoundOutcome = (typeof PLAN_ROUND_OUTCOMES)[number];

/**
 * Why a round failed. Never a silent build: the reason is stored, shown, and
 * the person chooses what happens next.
 *   - `no_credit`: Anthropic refused the call for money (Awesomic's account ran out);
 *   - `provider_error`: the provider could not be reached or answered with an error;
 *   - `unusable_reply`: the model answered, but not with a plan the rules can read.
 */
export const PLANNER_FAILURE_REASONS = ["no_credit", "provider_error", "unusable_reply"] as const;
export type PlannerFailureReason = (typeof PLANNER_FAILURE_REASONS)[number];

/** The words a person reads when planning failed. Each one leaves the choice to them. */
export const PLANNER_FAILURE_MESSAGES: Readonly<Record<PlannerFailureReason, string>> = {
  no_credit:
    "Planning stopped: the planner's model account has no credit left. Try again later, or build from your request.",
  provider_error: "Planning stopped: the model could not be reached. Try again, or build from your request.",
  unusable_reply: "Planning stopped: the model's answer could not be used. Try again, or build from your request.",
};

/**
 * A call the person left before it finished (they closed the page, moved on, or
 * the connection dropped): the planner stopped it. It is never shown — nothing
 * is written to the plan — but its tokens are still Awesomic's spend and are
 * recorded like any call.
 */
export const PLANNER_CALL_CANCELLED = "cancelled";
/** How a call that did not plan ended: a failure the person sees, or a cancellation nobody waits for. */
export type PlannerCallEnd = PlannerFailureReason | typeof PLANNER_CALL_CANCELLED;

export function isPlannerFailureReason(value: unknown): value is PlannerFailureReason {
  return typeof value === "string" && (PLANNER_FAILURE_REASONS as readonly string[]).includes(value);
}

export interface PlanQuestionRecord {
  id: string;
  topic: string;
  layer: PlannerLayer;
}

/**
 * The tokens one model call used. The call's model is the record's own.
 * `inputTokens` is the uncached input only; the cache counts are there when the
 * response reported them (the fixed system prompt is cached, #4877), so the
 * call's cost is priced with the cache rates and a hit can be seen on the row.
 */
export interface PlannerUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

/** One round's decision. Holds no question text: that lives on the plan. */
export interface PlanRoundRecord {
  round: number;
  /** 1 for a round's first call; a retry of a failed round counts up. */
  attempt: number;
  outcome: PlanRoundOutcome;
  /** Why the round failed or stopped; null when it asked or was complete. */
  reason: PlannerCallEnd | null;
  /** The design task type id, or null when the request is not a known design task type. */
  taskType: string | null;
  /** The Awesomic task category the model triaged the request into (#4877); null when it named none, or the call failed. */
  category: PlannerCategory | null;
  /** The persona that interviewed the request, from its category; null when the call failed. */
  persona: PlannerPersona | null;
  /** The model's one-line reading of the request. Null when there was no usable reply. */
  intent: string | null;
  model: string;
  latencyMs: number;
  questions: PlanQuestionRecord[];
  /** "The plan" the model wrote for the request; empty when the call failed or wrote none. */
  planSteps: string[];
  /** Null when the call failed before any token. */
  usage: PlannerUsage | null;
}
