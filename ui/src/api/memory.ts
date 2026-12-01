import * as v from "valibot";
import { ApiError, request } from "./client";

export const MemoryCategorySchema = v.picklist(["preferences", "profile", "topics"]);

export const MemoryItemSchema = v.object({
  id: v.string(),
  category: MemoryCategorySchema,
  content: v.string(),
  createdAt: v.string(),
  updatedAt: v.string(),
  sourceKind: v.optional(v.string()),
  sourceMessageId: v.optional(v.nullable(v.string())),
  revision: v.optional(v.number(), 1),
});

const MemoryListSchema = v.object({
  items: v.array(MemoryItemSchema),
  renderedBytes: v.number(),
  renderedLimitBytes: v.number(),
  admissionTokens: v.optional(v.number()),
  admissionTokenLimit: v.optional(v.number()),
  admissionLimitTokens: v.optional(v.number()),
  tokenEstimator: v.optional(v.string(), "utf8_bytes_div_2_v1"),
  revision: v.optional(v.number(), 0),
});
const MemorySingleSchema = v.object({
  item: MemoryItemSchema,
  renderedBytes: v.number(),
  renderedLimitBytes: v.number(),
  admissionTokens: v.optional(v.number(), 0),
  admissionLimitTokens: v.optional(v.number(), 20000),
  tokenEstimator: v.optional(v.string(), "utf8_bytes_div_2_v1"),
  revision: v.optional(v.number(), 0),
});

export const MemoryRefreshSettingsSchema = v.object({
  enabled: v.boolean(),
  timezone: v.string(),
  windowStartMinute: v.number(),
  // Display-only; the worker owns and enforces the route.
  provider: v.string(),
  model: v.string(),
  monthlyCapUsd: v.number(),
  perRunCapUsd: v.number(),
  consecutiveFailures: v.number(),
  pausedReason: v.nullable(v.string()),
  lastStatus: v.nullable(v.string()),
  lastStartedAt: v.nullable(v.string()),
  lastFinishedAt: v.nullable(v.string()),
});

export type MemoryCategory = v.InferOutput<typeof MemoryCategorySchema>;
export type MemoryItem = v.InferOutput<typeof MemoryItemSchema>;
export type MemoryList = v.InferOutput<typeof MemoryListSchema>;
export type MemoryUpdateResult = v.InferOutput<typeof MemorySingleSchema>;
export type MemoryRefreshSettings = v.InferOutput<typeof MemoryRefreshSettingsSchema>;

const MemoryTransferSchema = v.object({
  action: v.object({
    actionId: v.string(),
    taskId: v.string(),
    sessionId: v.string(),
    messageId: v.string(),
    reused: v.boolean(),
    queued: v.boolean(),
  }),
});

export function listMemory(): Promise<MemoryList> {
  return request<MemoryList>("/memory", { schema: MemoryListSchema });
}
export function transferMemory(text: string, includeProjects: boolean) {
  return request("/memory/transfer", {
    method: "POST",
    body: { text, include_projects: includeProjects },
    schema: MemoryTransferSchema,
  });
}

export function createMemory(input: { category: MemoryCategory; content: string }): Promise<MemoryUpdateResult> {
  return request<MemoryUpdateResult>("/memory", { method: "POST", body: input, schema: MemorySingleSchema });
}

export function updateMemory(
  id: string,
  input: { category?: MemoryCategory; content?: string },
  aggregateRevision: number,
): Promise<MemoryUpdateResult> {
  return request<MemoryUpdateResult>(`/memory/${id}`, {
    method: "PATCH",
    body: input,
    headers: { "If-Match": String(aggregateRevision) },
    schema: MemorySingleSchema,
  });
}

export async function deleteMemory(id: string, aggregateRevision: number): Promise<MemoryList> {
  await request<void>(`/memory/${id}`, { method: "DELETE", headers: { "If-Match": String(aggregateRevision) } });
  return listMemory();
}

export function getMemoryRefreshSettings(): Promise<MemoryRefreshSettings> {
  return request<MemoryRefreshSettings>("/memory/refresh-settings", { schema: MemoryRefreshSettingsSchema });
}

export function updateMemoryRefreshSettings(input: {
  enabled?: boolean;
  timezone?: string;
  windowStartMinute?: number;
}): Promise<MemoryRefreshSettings> {
  return request<MemoryRefreshSettings>("/memory/refresh-settings", {
    method: "PATCH",
    body: input,
    schema: MemoryRefreshSettingsSchema,
  });
}

export async function syncMemoryRefreshTimezone(
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): Promise<void> {
  if (!timezone) throw new Error("memory_refresh_timezone_unavailable");
  await updateMemoryRefreshSettings({ timezone });
}

export function memoryErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return fallback;
  const body = error.body as {
    code?: unknown;
    reason?: unknown;
    rendered_bytes?: unknown;
    rendered_limit_bytes?: unknown;
  };
  if (body.code === "memory_budget_exceeded") {
    return "Memory is full. Edit or delete an item, then try again.";
  }
  if (body.code === "memory_duplicate") return "This is already in your Memory.";
  if (body.reason === "memory_item_too_large") return "This memory is too long. Shorten it and try again.";
  if (body.code === "memory_revision_conflict" || body.code === "memory_revision_required") {
    return "Memory changed elsewhere. Reloaded the latest version; review it and try again.";
  }
  if (body.code === "invalid_memory_request") {
    return typeof body.reason === "string" && body.reason.trim() ? body.reason : "We couldn't find memory to add.";
  }
  return fallback;
}
