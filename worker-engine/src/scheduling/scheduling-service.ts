import { legacyTaskKindSql } from "@/projects/chat-access.ts";
/**
 * Data layer for scheduled agent runs. The single source of truth shared by the
 * scheduler daemon, the HTTP routes, and the agent `schedule` tool — so the
 * claim/advance/recurrence logic lives in exactly one place (AGENTS.md § Non-negotiable implementation rules and § Large-file rule).
 *
 * `claimDueSchedules` is the heart: in ONE transaction it locks due rows
 * (FOR UPDATE SKIP LOCKED — multi-replica safe), reserves a `pending` execution
 * for the fired window (UNIQUE(scheduled_run_id, scheduled_for) is the
 * idempotency backstop, §4 #14), and advances `next_run_at` (or completes the
 * schedule). The heavy fire IO (workspace seed + enqueue) happens AFTER the
 * lock is released, so a slow turn never blocks the claim transaction.
 */

import type { PoolClient } from "pg";
import { successorModelId } from "@/agent/model-capabilities/catalog.ts";
import {
  EXECUTION_ROUTE_DECISION_COLUMN,
  parseStoredRouteDecision,
  SCHEDULE_ROUTE_DECISION_COLUMN,
  serializeRouteDecision,
} from "@/agent/model-capabilities/persistence.ts";
import { resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import { readTrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import type { RouteDecisionV1, RouteResolutionV1, StudioEffort } from "@/agent/model-capabilities/types.ts";
import { isManagedCodexRoute, loadUserCodexRoute } from "@/agent/provider-auth/managed-codex-route.ts";
import { creationRouteFacts } from "@/agent/route-facts.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import { assertAgentTaskSource } from "@/marketplace/source-guard.ts";
import { cursorProviderEnabled } from "@/shared/config.ts";
import { ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { normalizeScheduleModelConfig, type ScheduleProvider } from "./model-config.ts";
import { computeNextRunAt, type Recurrence, validateRecurrence } from "./recurrence.ts";

const log = createLogger("scheduling-service");

export type ScheduleStatus = "active" | "paused" | "completed" | "archived";
export type ExecutionStatus = "pending" | "enqueued" | "running" | "succeeded" | "failed" | "skipped";

export interface ScheduledRunRow {
  id: string;
  team_id: string;
  project_id: string | null;
  created_by: string | null;
  /**
   * Who last changed the prompt or model (provider, model, effort). A fire gets
   * the creator's connected apps only while this is the creator: a team admin
   * may edit a teammate's schedule, and their words must not run on the
   * teammate's apps. Null for an editor whose account is gone.
   */
  instructions_edited_by: string | null;
  title: string;
  prompt: string;
  provider: ScheduleProvider;
  model: string;
  reasoning_effort: string;
  recurrence: Recurrence;
  timezone: string;
  next_run_at: Date | null;
  last_run_at: Date | null;
  status: ScheduleStatus;
  task_id: string | null;
  max_runs: number | null;
  run_count: number;
  created_at: Date;
  updated_at: Date;
  /**
   * The immutable routing decision this schedule was created with, exactly as
   * stored. Deliberately `unknown`: this row is projected straight onto the
   * wire and rendered in a list, so it must never be parsed here. One corrupt
   * decision has to cost its own schedule, not the whole schedules view — the
   * defect #1875 fixed for `provider`. `parseStoredRouteDecision` is called at
   * the execution boundary only, where failing closed is the correct answer.
   * `null` = a legacy row created before the contract; it executes as before.
   */
  route_decision: unknown;
}

export interface ScheduledRunExecutionRow {
  id: string;
  scheduled_run_id: string;
  scheduled_for: Date;
  task_id: string | null;
  message_id: string | null;
  agent_session_id: string | null;
  run_id: string | null;
  status: ExecutionStatus;
  started_at: Date | null;
  finished_at: Date | null;
  error: string | null;
  /** User-selected schedule route, snapshotted when this window is reserved. */
  requested_provider: string | null;
  requested_model: string | null;
  /** Route actually used by the worker after execution policy resolution. */
  effective_provider: string | null;
  effective_model: string | null;
  /** Cursor cost is reconciled globally and cannot be attributed per execution. */
  cost_attribution: "globally_reconciled" | null;
  model: string;
  reasoning_effort: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  created_at: Date;
}

/** A schedule whose window is due and reserved — ready for the daemon to fire. */
export interface ClaimedFire {
  schedule: ScheduledRunRow;
  executionId: string;
  scheduledFor: Date;
  /** True when reserving this fire bumped `run_count`: the cron claim does, run-now does not. */
  countedRun: boolean;
}

export interface CreateScheduledRunInput {
  teamId: string;
  projectId?: string | null;
  createdBy: string;
  title: string;
  prompt: string;
  provider?: ScheduleProvider;
  model?: string | null;
  reasoningEffort?: string | null;
  recurrence: unknown;
  timezone?: string;
  maxRuns?: number | null;
}

export interface UpdateScheduledRunInput {
  title?: string;
  prompt?: string;
  provider?: ScheduleProvider | null;
  model?: string | null;
  reasoningEffort?: string | null;
  recurrence?: unknown;
  timezone?: string;
  maxRuns?: number | null;
}

export interface CompleteExecutionInput {
  status: Extract<ExecutionStatus, "succeeded" | "failed">;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  model?: string | null;
  reasoningEffort?: string | null;
  effectiveProvider?: string | null;
  effectiveModel?: string | null;
  costAttribution?: "globally_reconciled" | null;
  runId?: string | null;
  error?: string | null;
}

const SCHEDULE_COLS = `id, team_id, project_id, created_by, instructions_edited_by, title, prompt, provider, model, reasoning_effort, recurrence, timezone, next_run_at, last_run_at, status, task_id, max_runs, run_count, created_at, updated_at, ${SCHEDULE_ROUTE_DECISION_COLUMN}`;
const EXECUTION_COLS =
  "id, scheduled_run_id, scheduled_for, task_id, message_id, agent_session_id, run_id, status, started_at, finished_at, error, requested_provider, requested_model, effective_provider, effective_model, cost_attribution, model, reasoning_effort, cost_usd, input_tokens, output_tokens, created_at";

// pg returns JSONB as an object, but a stringified column can slip through
// (driver drift, §4 #12) — guard on read. NUMERIC comes back as a string.
function mapSchedule(row: Record<string, unknown>): ScheduledRunRow {
  const raw = row.recurrence;
  const recurrence = (typeof raw === "string" ? JSON.parse(raw) : raw) as Recurrence;
  return { ...(row as unknown as ScheduledRunRow), recurrence };
}

function mapExecution(row: Record<string, unknown>): ScheduledRunExecutionRow {
  return {
    ...(row as unknown as ScheduledRunExecutionRow),
    cost_usd: Number(row.cost_usd ?? 0),
    input_tokens: Number(row.input_tokens ?? 0),
    output_tokens: Number(row.output_tokens ?? 0),
  };
}

export interface SchedulingStore {
  create(input: CreateScheduledRunInput): Promise<ScheduledRunRow>;
  list(filters: { teamId: string; projectId?: string | null; status?: ScheduleStatus }): Promise<ScheduledRunRow[]>;
  get(id: string): Promise<ScheduledRunRow | null>;
  /** `editedBy` is the person saving the change; see `instructions_edited_by`. */
  update(id: string, patch: UpdateScheduledRunInput, editedBy: string): Promise<ScheduledRunRow | null>;
  pause(id: string): Promise<ScheduledRunRow | null>;
  resume(id: string, now?: Date): Promise<ScheduledRunRow | null>;
  remove(id: string): Promise<void>;
  attachTask(id: string, taskId: string): Promise<void>;
  claimDueSchedules(now: Date, limit: number): Promise<ClaimedFire[]>;
  recordManualFire(scheduledRunId: string, now: Date): Promise<ClaimedFire | null>;
  markExecutionEnqueued(
    executionId: string,
    links: { taskId: string; messageId: string; agentSessionId: string },
  ): Promise<void>;
  /**
   * Record an execution as `skipped`, and — in the SAME transaction — give back
   * the run the claim counted but never spent.
   *
   * The two used to be separate calls, and the pair could diverge: a failed
   * refund left the execution overwritten as `failed` by the caller's catch
   * (which is the exact user-visible bug a Free member's schedule is supposed
   * not to have), and a worker that died between them left `run_count`
   * consumed forever. Fused, the skip and the refund commit together or not at
   * all.
   *
   * `scheduleId` is null when there is nothing to give back: a run-now fire
   * never counted a run, and neither does a skip that is not a Free member's.
   */
  skipExecutionAndRefund(executionId: string, reason: string, scheduleId: string | null): Promise<void>;
  completeExecution(executionId: string, result: CompleteExecutionInput): Promise<void>;
  listExecutions(scheduledRunId: string, opts?: { limit?: number }): Promise<ScheduledRunExecutionRow[]>;
  listAllForAdmin(opts?: { limit?: number; offset?: number }): Promise<ScheduledRunRow[]>;
  listAllExecutionsForAdmin(opts?: { limit?: number; offset?: number }): Promise<ScheduledRunExecutionRow[]>;
}

/**
 * Resolve the schedule's route ONCE, here, at the boundary that accepts the
 * user's selection — and refuse the schedule outright if it cannot be resolved.
 *
 * Refusing at creation is the whole point (`admission.ts`: "Refusing before the
 * turn is queued is the point. A rejected pair costs nothing; an
 * accepted-then-altered pair costs a provider call and a wrong answer"). A
 * schedule that cannot be routed today would otherwise sit on a cron and fail
 * silently, once per window, forever.
 *
 * No `alternativeId` is offered. Creation resolves the route the user actually
 * chose; it does not shop for a substitute. Whether Cursor-first routing should
 * apply to schedules is a real product question — it decides which budget pays
 * — and it belongs at creation with the user informed, not at fire time behind
 * their back.
 */
async function resolveScheduleRouteDecision(
  pool: PgPool,
  input: {
    provider: ScheduleProvider;
    model: string;
    effort: string | null;
    projectId: string | null;
    createdBy: string | null;
    teamId: string;
  },
): Promise<string> {
  const managedCodexRoute =
    input.provider === "codex" &&
    input.createdBy !== null &&
    isManagedCodexRoute(await loadUserCodexRoute(pool, input.createdBy, input.teamId));
  const resolved = await resolveScheduleRoute(pool, { ...input, managedCodexRoute });
  if (resolved.outcome !== "decided") {
    throw new ValidationError("this model cannot be scheduled right now", { model: resolved.reason });
  }
  return JSON.stringify(serializeRouteDecision(resolved));
}

/**
 * The schedule's route for one exact selection, resolved the way creation
 * resolves it: no alternative, so no Cursor-first substitution and no change
 * of payer. Creation refuses the schedule on a refusal; a fire refuses the fire.
 */
export async function resolveScheduleRoute(
  pool: PgPool,
  input: {
    provider: ScheduleProvider;
    model: string;
    effort: string | null;
    projectId: string | null;
    managedCodexRoute: boolean;
  },
): Promise<RouteResolutionV1> {
  const facts = await creationRouteFacts(pool, {
    provider: input.provider,
    projectId: input.projectId,
    managedCodexRoute: input.managedCodexRoute,
  });
  return resolveRoute({
    provider: input.provider,
    model: input.model,
    effort: (input.effort as StudioEffort | null) ?? null,
    facts,
  });
}

/**
 * Whether this schedule was saved on a model that has since retired. Such a
 * schedule fires as the successor (`normalizeScheduleModelConfig`), so its
 * stored decision describes a model that no longer runs.
 */
export function scheduleModelRetired(schedule: Pick<ScheduledRunRow, "model">): boolean {
  return typeof schedule.model === "string" && successorModelId(schedule.model.trim()) !== null;
}

/**
 * The stored decision a reserved fire freezes, or `null` when there is none to
 * freeze yet.
 *
 * A retired schedule's stored decision is never frozen: the worker revalidates
 * the snapshot against the session it claimed, and a decision naming the
 * retired model refused every successor session as `route_receipt_mismatch`.
 * Its fire resolves the successor's exact decision instead and binds that one
 * (`bindExecutionRouteDecision`), so the worker still has a receipt to check.
 */
export function scheduleRouteDecisionInForce(schedule: Pick<ScheduledRunRow, "model" | "route_decision">): unknown {
  return scheduleModelRetired(schedule) ? null : schedule.route_decision;
}

/**
 * Bind the decision a fire resolved for itself to its reserved execution, the
 * home the worker revalidates against. Only an execution that froze no decision
 * accepts one: a frozen snapshot is never replaced.
 */
export async function bindExecutionRouteDecision(
  pool: PgPool,
  executionId: string,
  decision: RouteDecisionV1,
): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE scheduled_run_executions SET ${EXECUTION_ROUTE_DECISION_COLUMN} = $2::jsonb
      WHERE id = $1 AND ${EXECUTION_ROUTE_DECISION_COLUMN} IS NULL`,
    [executionId, JSON.stringify(serializeRouteDecision(decision))],
  );
  if (rowCount !== 1) throw new Error("scheduled execution already carries a route decision");
}

/**
 * The schedule's stored decision, as a `::jsonb` parameter for the execution
 * snapshot.
 *
 * The value arrives as `unknown` because the list path deliberately never
 * parses it. Driver behaviour is the reason this exists at all: a JSONB column
 * comes back already decoded into an object, while the same value can still
 * reach here as text, and stringifying a string a second time would store a
 * quoted blob that `parseStoredRouteDecision` then rejects at the execution
 * boundary. Normalise once, here, and copy the decision verbatim — this must
 * not repair, re-resolve, or reshape it.
 */
function routeDecisionSnapshotParam(stored: unknown): string | null {
  if (stored === null || stored === undefined) return null;
  return typeof stored === "string" ? stored : JSON.stringify(stored);
}

/**
 * The decision behind a reserved execution, for the worker's own revalidation
 * against the runtime it actually acquired.
 *
 * The worker reads it from the database rather than from the queue message on
 * purpose: routing authority is worker-derived, and a decision that travelled
 * through a job payload would be caller-supplied input. Unlike the list path,
 * this one parses — a decision that cannot be read back exactly must stop the
 * turn, not be repaired into a different route.
 *
 * It reads the execution's own snapshot and never joins back to the schedule.
 * The schedule is mutable and the fire is not: a user editing the model between
 * reservation and the queued turn starting would otherwise have the worker
 * revalidate the new decision against a session already created for the old
 * provider. There is deliberately no fallback to `scheduled_runs` — an
 * execution reserved before the snapshot column existed reads NULL and takes
 * the same legacy path as a schedule that never had a decision. A retired
 * schedule's fire binds its successor decision here before it is queued
 * (`bindExecutionRouteDecision`).
 */
export async function routeDecisionForExecution(
  pool: PgPool,
  executionId: string,
): Promise<ReturnType<typeof parseStoredRouteDecision>> {
  const { rows } = await pool.query<{ route_decision: unknown }>(
    `SELECT ${EXECUTION_ROUTE_DECISION_COLUMN} FROM scheduled_run_executions WHERE id = $1`,
    [executionId],
  );
  if (rows.length === 0) return null;
  return parseStoredRouteDecision(rows[0]?.route_decision);
}

/**
 * Give back the run a claimed fire counted but never spent.
 *
 * Runs inside the caller's transaction so the decrement and the `skipped`
 * execution that explains it commit together — a refund on its own is how the
 * counter and the execution history used to disagree.
 */
async function refundCountedFire(client: Pick<PoolClient, "query">, scheduleId: string, now: Date): Promise<void> {
  const { rows } = await client.query(`SELECT ${SCHEDULE_COLS} FROM scheduled_runs WHERE id = $1 FOR UPDATE`, [
    scheduleId,
  ]);
  if (!rows[0]) return;
  const schedule = mapSchedule(rows[0]);
  const runCount = Math.max(schedule.run_count - 1, 0);
  // The claim completes a schedule whose fire reached `max_runs`. That
  // fire never ran, so reopen it at its next slot — unless it has none
  // left (a one-off whose only slot has passed), which stays completed.
  const completedByThisFire =
    schedule.status === "completed" && schedule.max_runs != null && runCount < schedule.max_runs;
  const nextRunAt = completedByThisFire ? computeNextRunAt(schedule.recurrence, now, schedule.timezone) : null;
  if (nextRunAt) {
    await client.query(`UPDATE scheduled_runs SET run_count = $2, status = 'active', next_run_at = $3 WHERE id = $1`, [
      scheduleId,
      runCount,
      nextRunAt,
    ]);
  } else {
    await client.query(`UPDATE scheduled_runs SET run_count = $2 WHERE id = $1`, [scheduleId, runCount]);
  }
}

export function createSchedulingStore(pool: PgPool): SchedulingStore {
  /** Advance a claimed schedule in-txn: bump counters, set next_run_at or complete. */
  /**
   * The next slot after a fire. On time, it follows the cadence from the slot
   * that fired. Behind schedule (the scheduler was off, or a long outage), the
   * missed slots collapse into this one fire: the next run is computed from
   * `now`, so turning the scheduler on never replays a backlog every tick.
   */
  function nextStateAfterFire(
    schedule: ScheduledRunRow,
    firedAt: Date,
    now: Date,
  ): { nextRunAt: Date | null; status: ScheduleStatus } {
    const runCount = schedule.run_count + 1;
    const hitMax = schedule.max_runs != null && runCount >= schedule.max_runs;
    let next = hitMax ? null : computeNextRunAt(schedule.recurrence, firedAt, schedule.timezone);
    if (next !== null && next.getTime() <= now.getTime()) {
      next = computeNextRunAt(schedule.recurrence, now, schedule.timezone);
    }
    return { nextRunAt: next, status: next === null ? "completed" : "active" };
  }

  return {
    async create(input) {
      const timezone = input.timezone ?? "UTC";
      const recurrence = validateRecurrence(input.recurrence, timezone);
      const nextRunAt = computeNextRunAt(recurrence, new Date(), timezone);
      const modelConfig = normalizeScheduleModelConfig({
        provider: input.provider,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        trial: await readTrialModelPolicy(pool, input.createdBy),
      });
      // The provider can be inferred from a `cursor/` model even when the request
      // omits an explicit provider, so gate creation here (the single chokepoint
      // for every create path) — a cursor schedule must not persist while the
      // provider is disabled, or it would fire past the flag on its own cron.
      if (modelConfig.provider === "cursor" && !cursorProviderEnabled()) {
        throw new ValidationError("provider is not available", { provider: "cursor provider is not enabled" });
      }
      const routeDecision = await resolveScheduleRouteDecision(pool, {
        provider: modelConfig.provider,
        model: modelConfig.model,
        effort: modelConfig.reasoningEffort ?? null,
        projectId: input.projectId ?? null,
        createdBy: input.createdBy,
        teamId: input.teamId,
      });
      const { rows } = await pool.query(
        `INSERT INTO scheduled_runs
           (team_id, project_id, created_by, instructions_edited_by, title, prompt, provider, model, reasoning_effort, recurrence, timezone, next_run_at, max_runs, ${SCHEDULE_ROUTE_DECISION_COLUMN})
         VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb)
         RETURNING ${SCHEDULE_COLS}`,
        [
          input.teamId,
          input.projectId ?? null,
          input.createdBy,
          input.title,
          input.prompt,
          modelConfig.provider,
          modelConfig.model,
          modelConfig.reasoningEffort,
          JSON.stringify(recurrence),
          timezone,
          nextRunAt,
          input.maxRuns ?? null,
          routeDecision,
        ],
      );
      return mapSchedule(rows[0]);
    },

    async list(filters) {
      const where: string[] = [
        "team_id = $1",
        `(task_id IS NULL OR EXISTS (SELECT 1 FROM tasks listed_task WHERE listed_task.id = scheduled_runs.task_id AND ${legacyTaskKindSql("listed_task")}))`,
      ];
      const params: unknown[] = [filters.teamId];
      if (filters.projectId) {
        params.push(filters.projectId);
        where.push(`project_id = $${params.length}`);
      }
      if (filters.status) {
        params.push(filters.status);
        where.push(`status = $${params.length}`);
      }
      const { rows } = await pool.query(
        `SELECT ${SCHEDULE_COLS} FROM scheduled_runs WHERE ${where.join(" AND ")} ORDER BY created_at DESC`,
        params,
      );
      return rows.map(mapSchedule);
    },

    async get(id) {
      const { rows } = await pool.query(`SELECT ${SCHEDULE_COLS} FROM scheduled_runs WHERE id = $1`, [id]);
      return rows[0] ? mapSchedule(rows[0]) : null;
    },

    async update(id, patch, editedBy) {
      const existing = await this.get(id);
      if (!existing) return null;
      const timezone = patch.timezone ?? existing.timezone;
      const sets: string[] = [];
      const params: unknown[] = [];
      const set = (col: string, value: unknown) => {
        params.push(value);
        sets.push(`${col} = $${params.length}`);
      };
      if (patch.title !== undefined) set("title", patch.title);
      if (patch.prompt !== undefined) set("prompt", patch.prompt);
      let instructionsChanged = patch.prompt !== undefined && patch.prompt !== existing.prompt;
      if (patch.provider !== undefined || patch.model !== undefined || patch.reasoningEffort !== undefined) {
        const modelConfig = normalizeScheduleModelConfig({
          provider: patch.provider ?? existing.provider,
          model: patch.model === undefined ? existing.model : patch.model,
          reasoningEffort: patch.reasoningEffort === undefined ? existing.reasoning_effort : patch.reasoningEffort,
          // The schedule fires as its creator, so their trial is the one it runs under.
          trial: await readTrialModelPolicy(pool, existing.created_by),
        });
        instructionsChanged ||=
          modelConfig.provider !== existing.provider ||
          modelConfig.model !== existing.model ||
          modelConfig.reasoningEffort !== existing.reasoning_effort;
        set("provider", modelConfig.provider);
        set("model", modelConfig.model);
        set("reasoning_effort", modelConfig.reasoningEffort);
        // A decision is immutable, but a NEW user-authored selection is a new
        // decision — that is the only way the stored route ever changes, and it
        // is a user action, never an execution-time recomputation.
        params.push(
          await resolveScheduleRouteDecision(pool, {
            provider: modelConfig.provider,
            model: modelConfig.model,
            effort: modelConfig.reasoningEffort ?? null,
            projectId: existing.project_id,
            createdBy: existing.created_by,
            teamId: existing.team_id,
          }),
        );
        sets.push(`${SCHEDULE_ROUTE_DECISION_COLUMN} = $${params.length}::jsonb`);
      }
      // Anyone else's change to the instructions turns the creator's apps off
      // for later fires; the creator saving the schedule turns them back on.
      const creatorSaved = existing.created_by !== null && existing.created_by === editedBy;
      if (creatorSaved || instructionsChanged) set("instructions_edited_by", editedBy);
      if (patch.maxRuns !== undefined) set("max_runs", patch.maxRuns);
      if (patch.timezone !== undefined) set("timezone", patch.timezone);
      if (patch.recurrence !== undefined || patch.timezone !== undefined) {
        const recurrence = validateRecurrence(patch.recurrence ?? existing.recurrence, timezone);
        params.push(JSON.stringify(recurrence));
        sets.push(`recurrence = $${params.length}::jsonb`);
        // Recompute the next fire only while the schedule is still active.
        const nextRunAt =
          existing.status === "active" ? computeNextRunAt(recurrence, new Date(), timezone) : existing.next_run_at;
        set("next_run_at", nextRunAt);
      }
      if (sets.length === 0) return existing;
      params.push(id);
      const { rows } = await pool.query(
        `UPDATE scheduled_runs SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING ${SCHEDULE_COLS}`,
        params,
      );
      return rows[0] ? mapSchedule(rows[0]) : null;
    },

    async pause(id) {
      const { rows } = await pool.query(
        `UPDATE scheduled_runs SET status = 'paused' WHERE id = $1 AND status = 'active' RETURNING ${SCHEDULE_COLS}`,
        [id],
      );
      return rows[0] ? mapSchedule(rows[0]) : null;
    },

    async resume(id, now = new Date()) {
      const existing = await this.get(id);
      if (!existing || existing.status !== "paused") return existing && existing.status !== "paused" ? existing : null;
      const nextRunAt = computeNextRunAt(existing.recurrence, now, existing.timezone);
      const status: ScheduleStatus = nextRunAt === null ? "completed" : "active";
      const { rows } = await pool.query(
        `UPDATE scheduled_runs SET status = $2, next_run_at = $3 WHERE id = $1 RETURNING ${SCHEDULE_COLS}`,
        [id, status, nextRunAt],
      );
      return rows[0] ? mapSchedule(rows[0]) : null;
    },

    async remove(id) {
      await pool.query(`DELETE FROM scheduled_runs WHERE id = $1`, [id]);
    },

    async attachTask(id, taskId) {
      const source = await pool.query<{ source: "agent" | "human" }>(
        `SELECT source FROM tasks WHERE id = $1 AND ${legacyTaskKindSql("tasks")}`,
        [taskId],
      );
      if (source.rows[0]) assertAgentTaskSource(source.rows[0].source, "attach to an AI schedule");
      await pool.query(`UPDATE scheduled_runs SET task_id = $2 WHERE id = $1 AND task_id IS NULL`, [id, taskId]);
    },

    async claimDueSchedules(now, limit) {
      return withDbRetry(async () => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const { rows } = await client.query(
            `SELECT ${SCHEDULE_COLS} FROM scheduled_runs
              WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= $1
              ORDER BY next_run_at ASC
              FOR UPDATE SKIP LOCKED
              LIMIT $2`,
            [now, limit],
          );
          const claimed: ClaimedFire[] = [];
          for (const raw of rows) {
            const schedule = mapSchedule(raw);
            const scheduledFor = schedule.next_run_at as Date;
            const exec = await client.query(
              `INSERT INTO scheduled_run_executions
                 (scheduled_run_id, scheduled_for, status, requested_provider, requested_model, model, reasoning_effort, ${EXECUTION_ROUTE_DECISION_COLUMN})
               VALUES ($1, $2, 'pending', $3, $4, $4, $5, $6::jsonb)
               ON CONFLICT (scheduled_run_id, scheduled_for) DO NOTHING
               RETURNING id`,
              [
                schedule.id,
                scheduledFor,
                schedule.provider,
                schedule.model,
                schedule.reasoning_effort,
                // Frozen inside the claim transaction, alongside the provider
                // and model this row already snapshots. An edit landing after
                // COMMIT changes the schedule, never this reserved fire.
                routeDecisionSnapshotParam(scheduleRouteDecisionInForce(schedule)),
              ],
            );
            const next = nextStateAfterFire(schedule, scheduledFor, now);
            await client.query(
              `UPDATE scheduled_runs SET next_run_at = $2, status = $3, last_run_at = $4, run_count = run_count + 1 WHERE id = $1`,
              [schedule.id, next.nextRunAt, next.status, scheduledFor],
            );
            // No execution id = this window was already reserved (re-tick / other replica). Skip.
            if (exec.rows[0]) claimed.push({ schedule, executionId: exec.rows[0].id, scheduledFor, countedRun: true });
          }
          await client.query("COMMIT");
          return claimed;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      });
    },

    async recordManualFire(scheduledRunId, now) {
      const schedule = await this.get(scheduledRunId);
      if (!schedule) return null;
      const { rows } = await pool.query(
        `INSERT INTO scheduled_run_executions
           (scheduled_run_id, scheduled_for, status, requested_provider, requested_model, model, reasoning_effort, ${EXECUTION_ROUTE_DECISION_COLUMN})
         VALUES ($1, $2, 'pending', $3, $4, $4, $5, $6::jsonb)
         ON CONFLICT (scheduled_run_id, scheduled_for) DO NOTHING
         RETURNING id`,
        [
          scheduledRunId,
          now,
          schedule.provider,
          schedule.model,
          schedule.reasoning_effort,
          routeDecisionSnapshotParam(scheduleRouteDecisionInForce(schedule)),
        ],
      );
      if (!rows[0]) return null;
      return { schedule, executionId: rows[0].id, scheduledFor: now, countedRun: false };
    },

    async markExecutionEnqueued(executionId, links) {
      await pool.query(
        `UPDATE scheduled_run_executions
            SET status = 'enqueued', task_id = $2, message_id = $3, agent_session_id = $4, started_at = NOW()
          WHERE id = $1`,
        [executionId, links.taskId, links.messageId, links.agentSessionId],
      );
    },

    async skipExecutionAndRefund(executionId, reason, scheduleId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `UPDATE scheduled_run_executions SET status = 'skipped', finished_at = NOW(), error = $2 WHERE id = $1`,
          [executionId, reason],
        );
        if (scheduleId) await refundCountedFire(client, scheduleId, new Date());
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async completeExecution(executionId, result) {
      await pool.query(
        `UPDATE scheduled_run_executions
            SET status = $2, finished_at = NOW(), cost_usd = $3, input_tokens = $4, output_tokens = $5,
                model = COALESCE($6, model), reasoning_effort = COALESCE($7, reasoning_effort),
                run_id = COALESCE($8, run_id), error = $9,
                effective_provider = COALESCE($10, effective_provider),
                effective_model = COALESCE($11, effective_model),
                cost_attribution = COALESCE($12, cost_attribution)
          WHERE id = $1`,
        [
          executionId,
          result.status,
          result.costUsd ?? 0,
          result.inputTokens ?? 0,
          result.outputTokens ?? 0,
          result.model ?? null,
          result.reasoningEffort ?? null,
          result.runId ?? null,
          result.error ?? null,
          result.effectiveProvider ?? null,
          result.effectiveModel ?? null,
          result.costAttribution ?? null,
        ],
      );
    },

    async listExecutions(scheduledRunId, opts) {
      const { rows } = await pool.query(
        `SELECT ${EXECUTION_COLS} FROM scheduled_run_executions
          WHERE scheduled_run_id = $1 ORDER BY scheduled_for DESC LIMIT $2`,
        [scheduledRunId, opts?.limit ?? 50],
      );
      return rows.map(mapExecution);
    },

    async listAllForAdmin(opts) {
      const { rows } = await pool.query(
        `SELECT ${SCHEDULE_COLS} FROM scheduled_runs ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        [opts?.limit ?? 100, opts?.offset ?? 0],
      );
      return rows.map(mapSchedule);
    },

    async listAllExecutionsForAdmin(opts) {
      const { rows } = await pool.query(
        `SELECT ${EXECUTION_COLS} FROM scheduled_run_executions ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        [opts?.limit ?? 100, opts?.offset ?? 0],
      );
      return rows.map(mapExecution);
    },
  };
}

export { log as schedulingServiceLog };
