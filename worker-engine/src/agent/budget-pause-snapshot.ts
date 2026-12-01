import { z } from "zod/v4";
import type { AgentEventEnvelope, ToolResultPayload, ToolUsePayload } from "@/shared/types/events.ts";
import {
  SOMIC_STUDIO_PLAN_TOOL_NAMES,
  STUDIO_PLAN_STATUS_VALUES,
  StudioPlanCreateInputSchema,
  StudioPlanDeleteInputSchema,
  type StudioPlanTaskStatus,
  StudioPlanUpdateInputSchema,
} from "./capabilities/studio-plan-tool.ts";

export interface BudgetPauseSnapshot {
  completed: string[];
  pending: string[];
  files: string[];
}

const [STUDIO_PLAN_CREATE_TOOL, STUDIO_PLAN_UPDATE_TOOL, , STUDIO_PLAN_DELETE_TOOL] = SOMIC_STUDIO_PLAN_TOOL_NAMES;
const StudioPlanResultSchema = z.object({
  task_id: z.string().min(1).max(40),
  subject: z.string().min(1).max(200).optional(),
  active_form: z.string().min(1).max(200).optional(),
  status: z.enum(STUDIO_PLAN_STATUS_VALUES).optional(),
});

interface SnapshotTask {
  subject: string;
  status: Exclude<StudioPlanTaskStatus, "deleted">;
}

/**
 * Projects a truthful pause summary from durable transcript facts only.
 * No model call, prompt mutation, or monetary value participates.
 */
export function buildBudgetPauseSnapshot(messages: readonly AgentEventEnvelope[]): BudgetPauseSnapshot {
  const results = toolResultsByUseId(messages);
  const tasks = new Map<string, SnapshotTask>();
  const files = new Set<string>();

  for (const message of messages) {
    if (message.content.type === "file_write") {
      const path = message.content.path.trim();
      if (!path) continue;
      if (message.content.deletedAt) files.delete(path);
      else files.add(path);
      continue;
    }
    if (message.content.type !== "tool_use") continue;
    applyPlanTool(message, message.content, results.get(message.content.toolUseId), tasks);
  }

  const completed: string[] = [];
  const pending: string[] = [];
  for (const task of tasks.values()) {
    if (task.status === "completed") completed.push(task.subject);
    else pending.push(task.subject);
  }
  return { completed, pending, files: [...files].sort() };
}

function toolResultsByUseId(messages: readonly AgentEventEnvelope[]): Map<string, ToolResultPayload> {
  const results = new Map<string, ToolResultPayload>();
  for (const message of messages) {
    if (message.content.type === "tool_result" && !message.content.isError) {
      results.set(message.content.toolUseId, message.content);
    }
  }
  return results;
}

function applyPlanTool(
  envelope: AgentEventEnvelope,
  toolUse: ToolUsePayload,
  toolResult: ToolResultPayload | undefined,
  tasks: Map<string, SnapshotTask>,
): void {
  if (toolUse.toolName === STUDIO_PLAN_CREATE_TOOL) {
    const input = StudioPlanCreateInputSchema.safeParse(toolUse.input);
    if (!input.success) return;
    const result = parsePlanResult(toolResult?.output);
    if (result?.status === "deleted") return;
    tasks.set(result?.task_id ?? `pending:${envelope.id}`, {
      subject: result?.subject ?? input.data.subject,
      status: normalizedTaskStatus(result?.status) ?? "pending",
    });
    return;
  }

  if (toolUse.toolName === STUDIO_PLAN_DELETE_TOOL) {
    const input = StudioPlanDeleteInputSchema.safeParse(toolUse.input);
    if (input.success) tasks.delete(input.data.task_id);
    return;
  }

  if (toolUse.toolName !== STUDIO_PLAN_UPDATE_TOOL) return;
  const input = StudioPlanUpdateInputSchema.safeParse(toolUse.input);
  if (!input.success) return;
  const result = parsePlanResult(toolResult?.output);
  const taskId = result?.task_id ?? input.data.task_id;
  const status = result?.status ?? input.data.status;
  if (status === "deleted") {
    tasks.delete(taskId);
    return;
  }
  const existing = tasks.get(taskId);
  if (!existing) return;
  tasks.set(taskId, {
    subject: result?.subject ?? input.data.subject ?? existing.subject,
    status: normalizedTaskStatus(status) ?? existing.status,
  });
}

function normalizedTaskStatus(status: StudioPlanTaskStatus | undefined): SnapshotTask["status"] | null {
  if (status === "pending" || status === "in_progress" || status === "completed") return status;
  return null;
}

function parsePlanResult(output: unknown): z.infer<typeof StudioPlanResultSchema> | null {
  const direct = StudioPlanResultSchema.safeParse(output);
  if (direct.success) return direct.data;
  const text = resultText(output);
  if (text === null) return null;
  try {
    const parsed = StudioPlanResultSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function resultText(output: unknown): string | null {
  if (typeof output === "string") return output;
  const parts = Array.isArray(output)
    ? output
    : output && typeof output === "object"
      ? (output as { content?: unknown }).content
      : null;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
  return text || null;
}
