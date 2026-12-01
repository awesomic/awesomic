/**
 * Scheduled Runs API — cron-for-agents.
 *
 * Wire format is snake_case; `request()` (api/client.ts) converts request
 * bodies camel→snake and responses snake→camel, so the UI sees camelCase
 * (AGENTS.md § Conditional gotchas). Valibot schemas below validate the POST-conversion
 * (camelCase) shape — same ordering as `api/skills.ts`, the §16 gold standard.
 *
 * Every enum field is a discriminated `v.union`/`v.picklist` so malformed LLM
 * or backend drift fails the schema gate instead of leaking through (§4 #16).
 */

import * as v from "valibot";
import { type AgentProvider, AgentProviderSchema } from "./agent-session";
import { ApiError, request } from "./client";

// ───────────────────────────── domain literals ─────────────────────────────

export type ScheduleStatus = "active" | "paused" | "completed" | "archived";
export type ExecutionStatus = "pending" | "enqueued" | "running" | "succeeded" | "failed" | "skipped";
export type RunNowStatus = "queued" | "busy" | "duplicate";
/** A schedule runs on the same providers a session does — reuse that one list
 *  (api/agent-session.ts) rather than keeping a second copy that drifts. */
export type ScheduleProvider = AgentProvider;
export type ScheduleReasoningEffort = "low" | "medium" | "high" | "xhigh";

const ScheduleStatusSchema = v.picklist(["active", "paused", "completed", "archived"]);
const ExecutionStatusSchema = v.picklist(["pending", "enqueued", "running", "succeeded", "failed", "skipped"]);
// This was its own picklist and it went stale: the backend infers `cursor`
// from a `cursor/…` model id and stores it, but the schedule list validates
// the whole array, so one Cursor schedule threw the entire schedules view.
const ScheduleProviderSchema = AgentProviderSchema;
const ScheduleReasoningEffortSchema = v.picklist(["low", "medium", "high", "xhigh"]);

// ───────────────────────────── recurrence union ─────────────────────────────

const RecurrenceSchema = v.variant("kind", [
  v.object({ kind: v.literal("once"), runAt: v.string() }),
  v.object({ kind: v.literal("interval"), everyMinutes: v.number() }),
  v.object({ kind: v.literal("daily"), hour: v.number(), minute: v.number() }),
  v.object({ kind: v.literal("weekly"), days: v.array(v.number()), hour: v.number(), minute: v.number() }),
  v.object({ kind: v.literal("monthly"), day: v.number(), hour: v.number(), minute: v.number() }),
  v.object({ kind: v.literal("cron"), expression: v.string() }),
]);
export type Recurrence = v.InferOutput<typeof RecurrenceSchema>;

// ───────────────────────────── schemas ─────────────────────────────

export const ScheduleSchema = v.object({
  id: v.string(),
  teamId: v.string(),
  projectId: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  title: v.string(),
  prompt: v.string(),
  provider: ScheduleProviderSchema,
  model: v.string(),
  reasoningEffort: ScheduleReasoningEffortSchema,
  recurrence: RecurrenceSchema,
  timezone: v.string(),
  nextRunAt: v.nullable(v.string()),
  lastRunAt: v.nullable(v.string()),
  status: ScheduleStatusSchema,
  taskId: v.nullable(v.string()),
  maxRuns: v.nullable(v.number()),
  runCount: v.number(),
  createdAt: v.string(),
  updatedAt: v.string(),
});
export type Schedule = v.InferOutput<typeof ScheduleSchema>;

export const ScheduleExecutionSchema = v.object({
  id: v.string(),
  scheduledRunId: v.string(),
  scheduledFor: v.string(),
  taskId: v.nullable(v.string()),
  messageId: v.nullable(v.string()),
  agentSessionId: v.nullable(v.string()),
  runId: v.nullable(v.string()),
  status: ExecutionStatusSchema,
  startedAt: v.nullable(v.string()),
  finishedAt: v.nullable(v.string()),
  error: v.nullable(v.string()),
  requestedProvider: v.optional(v.nullable(v.string())),
  requestedModel: v.optional(v.nullable(v.string())),
  effectiveProvider: v.optional(v.nullable(v.string())),
  effectiveModel: v.optional(v.nullable(v.string())),
  costAttribution: v.optional(v.nullable(v.picklist(["globally_reconciled"]))),
  model: v.string(),
  reasoningEffort: ScheduleReasoningEffortSchema,
  costUsd: v.number(),
  inputTokens: v.number(),
  outputTokens: v.number(),
  createdAt: v.string(),
});
export type ScheduleExecution = v.InferOutput<typeof ScheduleExecutionSchema>;

const ScheduleListResponseSchema = v.object({ scheduledRuns: v.array(ScheduleSchema) });
const ExecutionListResponseSchema = v.object({ executions: v.array(ScheduleExecutionSchema) });
const RunNowResponseSchema = v.object({
  status: v.picklist(["queued", "busy", "duplicate"]),
  executionId: v.nullable(v.string()),
});
export type RunNowResult = v.InferOutput<typeof RunNowResponseSchema>;
const DeleteResponseSchema = v.object({ deleted: v.literal(true) });

// ───────────────────────────── inputs / params ─────────────────────────────

export interface ListSchedulesParams {
  projectId?: string | null;
  status?: ScheduleStatus;
}

export interface CreateScheduleInput {
  title: string;
  prompt: string;
  recurrence: Recurrence;
  timezone?: string;
  maxRuns?: number | null;
  provider?: ScheduleProvider;
  model?: string | null;
  reasoningEffort?: ScheduleReasoningEffort | null;
  projectId?: string | null;
}

export type UpdateScheduleInput = Partial<CreateScheduleInput> & {
  status?: ScheduleStatus;
};

export interface PaginationParams {
  limit?: number;
  offset?: number;
}

// ───────────────────────────── path builders ─────────────────────────────

const BASE = "/scheduled-runs";

export function buildSchedulesPath(params?: ListSchedulesParams): string {
  const qs = new URLSearchParams();
  if (params?.projectId) qs.set("project_id", params.projectId);
  if (params?.status) qs.set("status", params.status);
  const query = qs.toString();
  return query ? `${BASE}?${query}` : BASE;
}

function buildPaginationPath(base: string, params?: PaginationParams): string {
  const qs = new URLSearchParams();
  if (typeof params?.limit === "number") qs.set("limit", String(params.limit));
  if (typeof params?.offset === "number") qs.set("offset", String(params.offset));
  const query = qs.toString();
  return query ? `${base}?${query}` : base;
}

function scheduleId(id: string): string {
  return `${BASE}/${encodeURIComponent(id)}`;
}

// ───────────────────────────── API surface ─────────────────────────────

export async function listSchedules(params?: ListSchedulesParams): Promise<{ schedules: Schedule[] }> {
  const res = await request<v.InferOutput<typeof ScheduleListResponseSchema>>(buildSchedulesPath(params), {
    retry: false,
    schema: ScheduleListResponseSchema,
  });
  return { schedules: res.scheduledRuns };
}

export async function getSchedule(id: string): Promise<Schedule | null> {
  try {
    return await request<Schedule>(scheduleId(id), { retry: false, schema: ScheduleSchema });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function createSchedule(input: CreateScheduleInput): Promise<Schedule> {
  return request<Schedule>(BASE, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ScheduleSchema,
  });
}

export async function updateSchedule(id: string, patch: UpdateScheduleInput): Promise<Schedule> {
  return request<Schedule>(scheduleId(id), {
    method: "PATCH",
    body: patch as unknown as Record<string, unknown>,
    schema: ScheduleSchema,
  });
}

export async function pauseSchedule(id: string): Promise<Schedule> {
  return request<Schedule>(`${scheduleId(id)}/pause`, { method: "POST", schema: ScheduleSchema });
}

export async function resumeSchedule(id: string): Promise<Schedule> {
  return request<Schedule>(`${scheduleId(id)}/resume`, { method: "POST", schema: ScheduleSchema });
}

export async function deleteSchedule(id: string): Promise<{ deleted: true }> {
  return request<{ deleted: true }>(scheduleId(id), { method: "DELETE", schema: DeleteResponseSchema });
}

export async function runScheduleNow(id: string): Promise<RunNowResult> {
  return request<RunNowResult>(`${scheduleId(id)}/run-now`, { method: "POST", schema: RunNowResponseSchema });
}

export async function listExecutions(
  id: string,
  params?: { limit?: number },
): Promise<{ executions: ScheduleExecution[] }> {
  const path = buildPaginationPath(`${scheduleId(id)}/executions`, params);
  const res = await request<v.InferOutput<typeof ExecutionListResponseSchema>>(path, {
    retry: false,
    schema: ExecutionListResponseSchema,
  });
  return { executions: res.executions };
}

// ───────────────────────────── admin (all teams, read-only) ─────────────────

export async function listAllSchedules(params?: PaginationParams): Promise<{ schedules: Schedule[] }> {
  const res = await request<v.InferOutput<typeof ScheduleListResponseSchema>>(
    buildPaginationPath("/admin/scheduled-runs", params),
    { retry: false, schema: ScheduleListResponseSchema },
  );
  return { schedules: res.scheduledRuns };
}

export async function listAllExecutions(params?: PaginationParams): Promise<{ executions: ScheduleExecution[] }> {
  const res = await request<v.InferOutput<typeof ExecutionListResponseSchema>>(
    buildPaginationPath("/admin/scheduled-runs/executions", params),
    { retry: false, schema: ExecutionListResponseSchema },
  );
  return { executions: res.executions };
}
