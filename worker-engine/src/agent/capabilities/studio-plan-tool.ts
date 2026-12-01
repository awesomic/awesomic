import { z } from "zod/v4";
import { describeToolArguments, guidedToolInput } from "./tool-argument-guide.ts";

export const STUDIO_PLAN_MCP_SERVER = "studio_plan" as const;

export const STUDIO_PLAN_TOOL_NAMES = {
  create: "plan_create",
  update: "plan_update",
  list: "plan_list",
  delete: "plan_delete",
} as const;

export const SOMIC_STUDIO_PLAN_TOOL_NAMES = [
  `mcp__${STUDIO_PLAN_MCP_SERVER}__${STUDIO_PLAN_TOOL_NAMES.create}`,
  `mcp__${STUDIO_PLAN_MCP_SERVER}__${STUDIO_PLAN_TOOL_NAMES.update}`,
  `mcp__${STUDIO_PLAN_MCP_SERVER}__${STUDIO_PLAN_TOOL_NAMES.list}`,
  `mcp__${STUDIO_PLAN_MCP_SERVER}__${STUDIO_PLAN_TOOL_NAMES.delete}`,
] as const;

export const STUDIO_PLAN_STATUS_VALUES = ["pending", "in_progress", "completed", "deleted"] as const;

export const StudioPlanCreateInputSchema = guidedToolInput(STUDIO_PLAN_TOOL_NAMES.create, {
  subject: z
    .string()
    .min(1)
    .max(200)
    .describe(
      "Required. The step as the user reads it when it is waiting, such as `Build the pricing page`, at most 200 characters.",
    ),
  active_form: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "The same step phrased as work in progress, such as `Building the pricing page`, at most 200 characters. Defaults to subject.",
    ),
  description: z
    .string()
    .max(1_000)
    .optional()
    .describe("Optional detail shown under the step, at most 1000 characters."),
});

export const StudioPlanUpdateInputSchema = guidedToolInput(STUDIO_PLAN_TOOL_NAMES.update, {
  task_id: z
    .string()
    .min(1)
    .max(40)
    .describe("Required. The task_id that plan_create returned for the step being updated."),
  status: z
    .enum(STUDIO_PLAN_STATUS_VALUES)
    .optional()
    .describe("pending, in_progress (working on it now), completed (done), or deleted (removes the step)."),
  subject: z.string().min(1).max(200).optional().describe("New wording of the step, at most 200 characters."),
  active_form: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("New in-progress wording, such as `Building the pricing page`, at most 200 characters."),
});

export const StudioPlanDeleteInputSchema = guidedToolInput(STUDIO_PLAN_TOOL_NAMES.delete, {
  task_id: z
    .string()
    .min(1)
    .max(40)
    .describe("Required. The task_id that plan_create returned for the step being deleted."),
});

export const StudioPlanTaskResultSchema = z.object({
  task_id: z.string().min(1).max(40),
  status: z.enum(STUDIO_PLAN_STATUS_VALUES),
  subject: z.string().min(1).max(200).optional(),
  active_form: z.string().min(1).max(200).optional(),
  description: z.string().max(1_000).optional(),
});

export const StudioPlanListResultSchema = z.object({
  tasks: z.array(StudioPlanTaskResultSchema).max(100),
  note: z.string().max(1_000).optional(),
});

export type StudioPlanTaskStatus = (typeof STUDIO_PLAN_STATUS_VALUES)[number];

export const STUDIO_PLAN_PROMPT = [
  "Planning:",
  "- For non-trivial requests, use `mcp__studio_plan__plan_list` first to reconcile any existing steps, then create only the missing concrete steps with `mcp__studio_plan__plan_create` (3-7 active steps total).",
  `- Arguments: \`plan_create\` takes ${describeToolArguments(StudioPlanCreateInputSchema)}, one step per call (\`?\` marks an optional argument). A new step starts \`pending\`, so it takes no status.`,
  "- Keep the plan current with `mcp__studio_plan__plan_update` as you work: pass the step's `task_id` and its new `status` (`in_progress` when you start it, `completed` when it is done).",
  "- Before your final response, mark every finished step `completed` and delete stale steps so the Plan card matches the work you actually finished.",
  "- The user sees this as the Plan card. An outdated plan is worse than no plan.",
  "- Skip planning only for a genuinely single-step request.",
  '- When you have just proposed a plan or recommendations and the user replies with a short approval (e.g. "go", "yes", "do it", "go with your recommendations"), execute that most recent proposal now. Do not restart, quietly switch to an earlier request in the conversation, or ask what to do again.',
].join("\n");
