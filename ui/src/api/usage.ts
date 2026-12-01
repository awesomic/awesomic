/**
 * Team-scoped usage API for Settings -> Usage.
 *
 * Backend returns snake_case; api/client converts to camelCase before Valibot
 * validation, so page code consumes typed camelCase data only.
 */

import * as v from "valibot";
import { buildQuery } from "../utils/query-builder";
import { BILLING_BLOCK_REASONS } from "./billing";
import { request } from "./client";

export const TEAM_USAGE_KINDS = [
  "token",
  "image_gen",
  "video_gen",
  "sandbox_compute",
  "audio_transcription",
  "connector_usage",
  "drive_storage",
] as const;

const UsageKindSchema = v.picklist(TEAM_USAGE_KINDS);

const UsagePeriodSchema = v.object({
  from: v.nullable(v.string()),
  to: v.nullable(v.string()),
  resetAt: v.nullable(v.string()),
});

const UsageBudgetSchema = v.object({
  limitUsd: v.number(),
  creditBalanceUsd: v.number(),
  effectiveLimitUsd: v.number(),
  usedUsd: v.number(),
  remainingUsd: v.nullable(v.number()),
  usagePct: v.nullable(v.number()),
  unlimitedBudget: v.boolean(),
  userCapUsd: v.nullable(v.number()),
  blockReason: v.nullable(v.picklist(BILLING_BLOCK_REASONS)),
});

const TokenCountsSchema = v.object({
  inputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  outputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  cacheReadInputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  cacheCreationInputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export type UsageTokenCounts = v.InferOutput<typeof TokenCountsSchema>;

/**
 * A worker that predates the per-source counters omits them. During a rolling
 * deploy the Usage page still renders, showing zero tokens instead of failing.
 */
const TokenSourceCountsSchema = v.optional(TokenCountsSchema, () => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
}));

const TeamUsagePersonSchema = v.object({
  studioTokens: TokenSourceCountsSchema,
  subscriptionTokens: TokenSourceCountsSchema,
  userId: v.string(),
  email: v.string(),
  name: v.nullable(v.string()),
  spendUsd: v.number(),
  spendPct: v.number(),
  runCount: v.number(),
  totalRecords: v.number(),
  tokenSpendUsd: v.number(),
  imageGenSpendUsd: v.number(),
  videoGenSpendUsd: v.number(),
  /** Connected-app usage (`connector_usage`), labeled "Apps". */
  connectorUsageSpendUsd: v.number(),
  otherSpendUsd: v.number(),
  topModel: v.nullable(v.string()),
  lastActivityAt: v.nullable(v.string()),
});

const TeamUsageTotalsSchema = v.object({
  studioTokens: TokenSourceCountsSchema,
  subscriptionTokens: TokenSourceCountsSchema,
  totalRecords: v.number(),
  runCount: v.number(),
  totalSpendUsd: v.number(),
  tokenSpendUsd: v.number(),
  imageGenSpendUsd: v.number(),
  videoGenSpendUsd: v.number(),
  /** Connected-app usage (`connector_usage`), labeled "Apps". */
  connectorUsageSpendUsd: v.number(),
  otherSpendUsd: v.number(),
  imageGenCount: v.number(),
  videoGenCount: v.number(),
});

const TeamUsageModelSchema = v.object({
  model: v.string(),
  type: UsageKindSchema,
  spendUsd: v.number(),
  spendPct: v.number(),
  totalRecords: v.number(),
});

const DailyModelSchema = v.object({
  model: v.string(),
  spendUsd: v.number(),
});

const TeamUsageDailySchema = v.object({
  date: v.string(),
  totalSpendUsd: v.number(),
  tokenSpendUsd: v.number(),
  imageGenSpendUsd: v.number(),
  videoGenSpendUsd: v.number(),
  /** Connected-app usage (`connector_usage`), labeled "Apps". */
  connectorUsageSpendUsd: v.number(),
  otherSpendUsd: v.number(),
  totalRecords: v.number(),
  models: v.array(DailyModelSchema),
});

const TaskSourceDaySchema = v.object({
  date: v.string(),
  agentTasks: v.number(),
  humanTasks: v.number(),
});

export const TeamUsageResponseSchema = v.object({
  team: v.nullable(v.object({ id: v.string(), name: v.string() })),
  period: UsagePeriodSchema,
  budget: v.nullable(UsageBudgetSchema),
  me: v.nullable(TeamUsagePersonSchema),
  totals: v.nullable(TeamUsageTotalsSchema),
  byModel: v.array(TeamUsageModelSchema),
  daily: v.array(TeamUsageDailySchema),
  taskSourcesDaily: v.array(TaskSourceDaySchema),
  users: v.nullable(v.array(TeamUsagePersonSchema)),
});

export type TeamUsageResponse = v.InferOutput<typeof TeamUsageResponseSchema>;
export type TeamUsagePerson = v.InferOutput<typeof TeamUsagePersonSchema>;
export type TeamUsageModel = v.InferOutput<typeof TeamUsageModelSchema>;
export type TeamUsageDaily = v.InferOutput<typeof TeamUsageDailySchema>;
export type TaskSourceDay = v.InferOutput<typeof TaskSourceDaySchema>;

export interface TeamUsageParams {
  from?: string;
  to?: string;
}

export function buildTeamUsagePath(params?: TeamUsageParams): string {
  return `/teams/usage${buildQuery({ from: params?.from, to: params?.to })}`;
}

export async function fetchTeamUsage(params?: TeamUsageParams): Promise<TeamUsageResponse> {
  return request<TeamUsageResponse>(buildTeamUsagePath(params), { schema: TeamUsageResponseSchema });
}
