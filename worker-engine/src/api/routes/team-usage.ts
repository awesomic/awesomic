/**
 * Team-scoped usage report for Settings -> Usage.
 *
 * The endpoint never accepts a client-provided team id. It scopes all usage to
 * AuthContext.teamId and only includes per-user rows for team owners/app admins.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import { buildWhereClause } from "@/monitoring/usage-filters.ts";
import {
  createUsageStore,
  type DailyUsage,
  type ModelUsage,
  type UsageFilters,
  type UsageSummary,
  type UserUsage,
  ZERO_TOKEN_COUNTS,
} from "@/monitoring/usage-store.ts";

interface TopUserModelRow {
  user_id: string;
  model: string;
  recorded_at: string;
}

interface TaskSourceDayRow {
  date: string;
  agent_tasks: string;
  human_tasks: string;
}

interface TeamIdentityRow {
  id: string;
  name: string;
  max_usage_per_user_monthly_usd: string | number | null;
  unlimited_budget: boolean | null;
}

function parseMoneyOrNull(value: string | number | null): number | null {
  if (value == null) return null;
  const parsed = typeof value === "number" ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : null;
}

function toDateStr(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function currentMonthWindow(now = new Date()): { from: string; to: string; reset_at: string } {
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return {
    from: toDateStr(monthStart),
    to: toDateStr(now),
    reset_at: nextMonthStart.toISOString(),
  };
}

function parseFilters(url: URL): { filters: Omit<UsageFilters, "teamId">; resetAt: string } {
  const current = currentMonthWindow();
  return {
    filters: {
      from: url.searchParams.get("from") || current.from,
      to: url.searchParams.get("to") || current.to,
    },
    resetAt: current.reset_at,
  };
}

/**
 * Spend keeps sub-cent precision: a month of app calls can total less than a
 * cent, and the page says "<$0.01" rather than "$0.00". The page rounds for display.
 */
export const USAGE_SPEND_DECIMALS = 6;

function rawToCredit(rawCostUsd: number, billingService?: BillingService): number {
  const scale = 10 ** USAGE_SPEND_DECIMALS;
  return billingService
    ? billingService.toCreditSpendUsd(rawCostUsd, USAGE_SPEND_DECIMALS)
    : Math.round(rawCostUsd * scale) / scale;
}

function mapSummary(summary: UsageSummary, billingService?: BillingService) {
  return {
    studio_tokens: summary.studio_tokens,
    subscription_tokens: summary.subscription_tokens,
    total_records: summary.total_records,
    run_count: summary.run_count,
    total_spend_usd: rawToCredit(summary.total_cost_usd, billingService),
    token_spend_usd: rawToCredit(summary.token_cost_usd, billingService),
    image_gen_spend_usd: rawToCredit(summary.image_gen_cost_usd, billingService),
    video_gen_spend_usd: rawToCredit(summary.video_gen_cost_usd, billingService),
    connector_usage_spend_usd: rawToCredit(summary.connector_usage_cost_usd, billingService),
    other_spend_usd: rawToCredit(summary.other_cost_usd, billingService),
    image_gen_count: summary.image_gen_count,
    video_gen_count: summary.video_gen_count,
  };
}

function mapModel(model: ModelUsage, teamSpendUsd: number, billingService?: BillingService) {
  const spendUsd = rawToCredit(model.total_cost_usd, billingService);
  return {
    model: model.model,
    type: model.type,
    spend_usd: spendUsd,
    spend_pct: teamSpendUsd > 0 ? Math.round((spendUsd / teamSpendUsd) * 1000) / 10 : 0,
    total_records: model.total_records,
  };
}

function mapDaily(day: DailyUsage, billingService?: BillingService) {
  return {
    date: day.date,
    total_spend_usd: rawToCredit(day.total_cost_usd, billingService),
    token_spend_usd: rawToCredit(day.token_cost_usd, billingService),
    image_gen_spend_usd: rawToCredit(day.image_gen_cost_usd, billingService),
    video_gen_spend_usd: rawToCredit(day.video_gen_cost_usd, billingService),
    connector_usage_spend_usd: rawToCredit(day.connector_usage_cost_usd, billingService),
    other_spend_usd: rawToCredit(day.other_cost_usd, billingService),
    total_records: day.total_records,
    models: day.models.map((m) => ({
      model: m.model,
      spend_usd: rawToCredit(m.cost_usd, billingService),
    })),
  };
}

function mapUser(
  user: UserUsage,
  teamSpendUsd: number,
  meta: Map<string, { topModel: string | null; lastActivityAt: string | null }>,
  billingService?: BillingService,
) {
  const spendUsd = rawToCredit(user.total_cost_usd, billingService);
  return {
    studio_tokens: user.studio_tokens,
    subscription_tokens: user.subscription_tokens,
    user_id: user.user_id,
    email: user.email,
    name: user.name,
    spend_usd: spendUsd,
    spend_pct: teamSpendUsd > 0 ? Math.round((spendUsd / teamSpendUsd) * 1000) / 10 : 0,
    run_count: user.run_count,
    total_records: user.total_records,
    token_spend_usd: rawToCredit(user.token_cost_usd, billingService),
    image_gen_spend_usd: rawToCredit(user.image_gen_cost_usd, billingService),
    video_gen_spend_usd: rawToCredit(user.video_gen_cost_usd, billingService),
    connector_usage_spend_usd: rawToCredit(user.connector_usage_cost_usd, billingService),
    other_spend_usd: rawToCredit(user.other_cost_usd, billingService),
    top_model: meta.get(user.user_id)?.topModel ?? null,
    last_activity_at: meta.get(user.user_id)?.lastActivityAt ?? null,
  };
}

async function loadUserMeta(
  pool: PgPool,
  filters: UsageFilters,
): Promise<Map<string, { topModel: string | null; lastActivityAt: string | null }>> {
  const { clause, params } = buildWhereClause(filters, 0);
  const where = clause ? `${clause} AND ur.user_id IS NOT NULL` : "WHERE ur.user_id IS NOT NULL";
  const result = await pool.query<TopUserModelRow>(
    `WITH user_models AS (
       SELECT
         ur.user_id,
         ur.model,
         MAX(ur.recorded_at) AS recorded_at,
         SUM(ur.cost_usd) AS model_cost_usd,
         ROW_NUMBER() OVER (PARTITION BY ur.user_id ORDER BY SUM(ur.cost_usd) DESC, MAX(ur.recorded_at) DESC) AS rn
       FROM usage_records ur
       ${where}
       GROUP BY ur.user_id, ur.model
     )
     SELECT user_id, model, recorded_at
     FROM user_models
     WHERE rn = 1`,
    params,
  );

  const meta = new Map<string, { topModel: string | null; lastActivityAt: string | null }>();
  for (const row of result.rows) {
    meta.set(row.user_id, {
      topModel: row.model,
      lastActivityAt: row.recorded_at,
    });
  }
  return meta;
}

/** Same 90-day horizon as the daily spend chart; the UI mirrors it as TASK_CHART_MAX_DAYS. */
const TASK_SOURCES_MAX_DAYS = 90;

/**
 * Tasks started per day, split by who does the work. `tasks.source` is a closed
 * enum ('agent' | 'human'); each FILTER names its member so a new source is not
 * silently counted as either side. Archived tasks still count: the work happened.
 */
async function loadTaskSourcesDaily(pool: PgPool, filters: UsageFilters) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (filters.from) {
    params.push(filters.from);
    conditions.push(`t.created_at >= $${params.length}`);
  }
  if (filters.to) {
    params.push(filters.to);
    conditions.push(`t.created_at < ($${params.length}::date + interval '1 day')`);
    // Bound the scan however wide the requested window is: only the latest days are charted.
    params.push(TASK_SOURCES_MAX_DAYS - 1);
    conditions.push(`t.created_at >= ($${params.length - 1}::date - make_interval(days => $${params.length}))`);
  }
  if (filters.teamId) {
    params.push(filters.teamId);
    conditions.push(`t.team_id = $${params.length}`);
  }
  if (filters.userId) {
    params.push(filters.userId);
    conditions.push(`t.created_by = $${params.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const result = await pool.query<TaskSourceDayRow>(
    `SELECT
       DATE(t.created_at)::text AS date,
       COUNT(*) FILTER (WHERE t.source = 'agent') AS agent_tasks,
       COUNT(*) FILTER (WHERE t.source = 'human') AS human_tasks
     FROM tasks t
     ${where}
     GROUP BY DATE(t.created_at)
     ORDER BY DATE(t.created_at)`,
    params,
  );
  return result.rows.map((row) => ({
    date: row.date,
    agent_tasks: Number(row.agent_tasks),
    human_tasks: Number(row.human_tasks),
  }));
}

export function createTeamUsageHandlers(pool: PgPool, billingService?: BillingService) {
  // Settings -> Usage is a credit-spend surface, not an operational-cost
  // report. Personal subscription usage therefore remains visible to admins
  // elsewhere but must never consume this team's budget.
  const usageStore = createUsageStore(pool, { costBasis: "studio_billable" });

  async function handleGetUsage(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) {
      return jsonResponse({
        team: null,
        period: { from: null, to: null, reset_at: null },
        budget: null,
        me: null,
        totals: null,
        by_model: [],
        daily: [],
        task_sources_daily: [],
        users: null,
      });
    }

    const url = new URL(req.url);
    const { filters: periodFilters, resetAt } = parseFilters(url);
    const filters: UsageFilters = { ...periodFilters, teamId: ctx.teamId };
    const canInspectUsers = ctx.userRole === "admin" || ctx.teamRole === "owner";
    const viewerFilters: UsageFilters = canInspectUsers ? filters : { ...filters, userId: ctx.userId };

    const teamResult = await pool.query<TeamIdentityRow>(
      `SELECT id, name, max_usage_per_user_monthly_usd, unlimited_budget
       FROM teams
       WHERE id = $1`,
      [ctx.teamId],
    );
    const team = teamResult.rows[0] ?? null;

    const [summary, models, daily, users, userMeta, quota, taskSourcesDaily] = await Promise.all([
      usageStore.getSummary(filters),
      usageStore.getByModel(viewerFilters),
      usageStore.getDaily(viewerFilters),
      usageStore.getByUser(viewerFilters),
      loadUserMeta(pool, viewerFilters),
      billingService ? billingService.checkQuota(ctx.userId, ctx.teamId) : Promise.resolve(null),
      loadTaskSourcesDaily(pool, viewerFilters),
    ]);

    const totals = mapSummary(summary, billingService);
    const teamSpendUsd = totals.total_spend_usd;
    const budgetLimit = quota?.limit ?? 0;
    const effectiveLimit = quota?.effectiveLimit ?? 0;
    const creditBalance = quota?.creditBalance ?? 0;
    // A team budget is one-time, not monthly: measure it against what the team has
    // spent since it was set (the gate's own `teamUsed`), not this period's spend.
    const budgetUsedUsd = quota?.teamBudgetUsd !== undefined ? quota.teamUsed : teamSpendUsd;
    const remainingUsd = quota?.unlimitedBudget
      ? null
      : Math.max(0, Math.round((effectiveLimit - budgetUsedUsd) * 100) / 100);
    const usagePct =
      !quota?.unlimitedBudget && effectiveLimit > 0 ? Math.round((budgetUsedUsd / effectiveLimit) * 1000) / 10 : null;

    const meRaw = users.find((u) => u.user_id === ctx.userId) ?? null;
    const modelSpendUsd = canInspectUsers ? teamSpendUsd : rawToCredit(meRaw?.total_cost_usd ?? 0, billingService);

    return jsonResponse({
      team: team
        ? {
            id: team.id,
            name: team.name,
          }
        : null,
      period: {
        from: periodFilters.from ?? null,
        to: periodFilters.to ?? null,
        reset_at: resetAt,
      },
      budget: {
        limit_usd: budgetLimit,
        credit_balance_usd: creditBalance,
        effective_limit_usd: effectiveLimit,
        used_usd: budgetUsedUsd,
        remaining_usd: remainingUsd,
        usage_pct: usagePct,
        unlimited_budget: quota?.unlimitedBudget ?? team?.unlimited_budget === true,
        user_cap_usd: quota?.userCap ?? parseMoneyOrNull(team?.max_usage_per_user_monthly_usd ?? null),
        block_reason: quota?.blockReason ?? null,
      },
      me: meRaw
        ? mapUser(meRaw, teamSpendUsd, userMeta, billingService)
        : {
            user_id: ctx.userId,
            email: ctx.email,
            name: ctx.name || null,
            studio_tokens: ZERO_TOKEN_COUNTS,
            subscription_tokens: ZERO_TOKEN_COUNTS,
            spend_usd: 0,
            spend_pct: 0,
            run_count: 0,
            total_records: 0,
            token_spend_usd: 0,
            image_gen_spend_usd: 0,
            video_gen_spend_usd: 0,
            connector_usage_spend_usd: 0,
            other_spend_usd: 0,
            top_model: null,
            last_activity_at: null,
          },
      totals,
      by_model: models.map((m) => mapModel(m, modelSpendUsd, billingService)),
      daily: daily.map((d) => mapDaily(d, billingService)),
      task_sources_daily: taskSourcesDaily,
      users: canInspectUsers ? users.map((u) => mapUser(u, teamSpendUsd, userMeta, billingService)) : null,
    });
  }

  return { handleGetUsage };
}
