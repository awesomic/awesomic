/**
 * Which planner model runs (#4710): Claude Haiku 5.5 on Awesomic's account,
 * except in a local checkout that asked for the scripted model on purpose
 * (`isLocalScriptedPlannerEnabled`: three guards, never true in Production).
 */

import { createAnthropicPlannerModel, type PlannerModel } from "./anthropic-planner-model.ts";
import { createScriptedPlannerModel, isLocalScriptedPlannerEnabled } from "./scripted-planner-model.ts";

let scripted: PlannerModel | null = null;

export function createPlannerModel(env: NodeJS.ProcessEnv = process.env): PlannerModel {
  if (!isLocalScriptedPlannerEnabled(env)) return createAnthropicPlannerModel();
  // One instance, so its "fail once, then plan" memory spans the requests of a session.
  scripted ??= createScriptedPlannerModel();
  return scripted;
}
