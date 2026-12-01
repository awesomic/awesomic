/**
 * Per-task project file usage API wrapper.
 *
 * Backend wire shape is snake_case; api/client.ts converts to camelCase before
 * Valibot validation, so consumers only see camelCase.
 */

import * as v from "valibot";
import { request } from "./client";

const UsageTypeSchema = v.picklist(["reused_asset", "reference_only", "content_source", "brand_rule", "edited"]);

export const TaskFileUsageSchema = v.object({
  taskId: v.optional(v.string()),
  sessionId: v.optional(v.nullable(v.string())),
  sourceRunId: v.optional(v.nullable(v.string())),
  sourceUsageId: v.optional(v.nullable(v.string())),
  fileId: v.string(),
  fileName: v.string(),
  path: v.optional(v.nullable(v.string())),
  usageType: UsageTypeSchema,
  phase: v.string(),
  role: v.string(),
  recordedAt: v.string(),
});

const TaskFileUsageListSchema = v.array(TaskFileUsageSchema);

export type TaskFileUsage = v.InferOutput<typeof TaskFileUsageSchema>;
export type RunFileUsage = TaskFileUsage;
export type FileUsageType = v.InferOutput<typeof UsageTypeSchema>;

export function buildTaskFileUsagePath(taskId: string): string {
  return `/agent/tasks/${taskId}/file-usage`;
}

export async function listTaskFileUsage(taskId: string): Promise<TaskFileUsage[]> {
  return await request<TaskFileUsage[]>(buildTaskFileUsagePath(taskId), { schema: TaskFileUsageListSchema });
}
