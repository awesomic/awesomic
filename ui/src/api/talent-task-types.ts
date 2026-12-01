import * as v from "valibot";
import { request } from "./client";

/** What a client with no plan must buy before the Marketplace accepts a type (#4973). */
export const TALENT_TYPE_PURCHASES = ["trial", "plan"] as const;
export type TalentTypePurchase = (typeof TALENT_TYPE_PURCHASES)[number];

/**
 * `reasonCode` beside `canSubmit: true` when every listed type would start On hold (the Marketplace's
 * `TaskTypeController`): no free task slot on the plan, or a pay-as-you-go balance at zero. The task is
 * still created, On hold and not sent to matching.
 */
export const WILL_START_ON_HOLD = "will_start_on_hold";

const TalentTaskTypesSchema = v.object({
  taskTypes: v.array(
    v.object({
      id: v.string(),
      slug: v.nullable(v.string()),
      title: v.string(),
      // Null when the client can order it; set only for a client with no plan (`canSubmit` false).
      requires: v.optional(v.nullable(v.picklist(TALENT_TYPE_PURCHASES)), null),
    }),
  ),
  canSubmit: v.boolean(),
  reasonCode: v.nullable(v.string()),
});

export type TalentTaskTypes = v.InferOutput<typeof TalentTaskTypesSchema>;
export type TalentTaskType = TalentTaskTypes["taskTypes"][number];

/**
 * The task types the client can order right now, in Marketplace order. A client with no plan gets the
 * types a trial or a plan unlocks (each with `requires`) while the Admin no-plan Planner switch is on;
 * otherwise nothing when they cannot order.
 */
export const getTalentTaskTypes = (signal?: AbortSignal) =>
  request<TalentTaskTypes>("/marketplace/human-task-types", {
    schema: TalentTaskTypesSchema,
    ...(signal ? { signal } : {}),
  });
