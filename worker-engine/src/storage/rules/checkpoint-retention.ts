import {
  CHECKPOINT_RETENTION_PER_TASK,
  type CheckpointSnapshotRef,
  deleteCheckpointSnapshotsAndRows,
  selectPrunableCheckpoints,
} from "@/agent/checkpoints.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { AGENT_SESSION_COMPACTING_STATUS } from "@/shared/types/events.ts";
import type { StorageSweepRule, StorageSweepRuleResult } from "../sweep-daemon.ts";

const log = createLogger("checkpoint-retention-sweep");

export const ACTIVE_CHECKPOINT_SWEEP_SESSION_STATUSES = [
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
] as const;
export const DEFAULT_CHECKPOINT_RETENTION_TASK_BATCH_SIZE = 25;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface RetentionCheckpointInput {
  id: string;
  triggeredBy: "user" | "agent" | "imported";
  createdAt: Date;
}

export interface CheckpointRetentionTaskCandidate {
  taskId: string;
  autoPrunableCount: number;
  userPrunableCount: number;
}

export interface CheckpointRetentionRuleOptions {
  artifactsRoot?: string;
  keep?: number;
  maxUserAgeDays?: number | null;
  batchSize?: number;
  now?: () => Date;
}

export interface CheckpointRetentionSweepResult extends StorageSweepRuleResult {
  tasksScanned: number;
  checkpointsPruned: number;
  failures: number;
  bytesFreed: number;
}

export function isTaskActiveForCheckpointSweep(statuses: string[]): boolean {
  return statuses.some((status) => (ACTIVE_CHECKPOINT_SWEEP_SESSION_STATUSES as readonly string[]).includes(status));
}

export function selectAutoCheckpointIdsToPrune(checkpoints: RetentionCheckpointInput[], keep: number): string[] {
  const retained = Math.max(0, keep);
  const auto = checkpoints.filter((checkpoint) => checkpoint.triggeredBy !== "user").sort(compareOldestFirst);
  return auto.slice(0, Math.max(0, auto.length - retained)).map((checkpoint) => checkpoint.id);
}

export function selectUserCheckpointIdsToPrune(checkpoints: RetentionCheckpointInput[], cutoff: Date | null): string[] {
  if (!cutoff) return [];
  const users = checkpoints.filter((checkpoint) => checkpoint.triggeredBy === "user").sort(compareNewestFirst);
  const newest = users[0]?.id ?? null;
  return users
    .filter((checkpoint) => checkpoint.id !== newest && checkpoint.createdAt.getTime() < cutoff.getTime())
    .sort(compareOldestFirst)
    .map((checkpoint) => checkpoint.id);
}

export function checkpointUserCutoffDate(maxUserAgeDays: number | null, now: Date): Date | null {
  if (maxUserAgeDays === null) return null;
  return new Date(now.getTime() - Math.max(1, maxUserAgeDays) * MS_PER_DAY);
}

function compareOldestFirst(a: RetentionCheckpointInput, b: RetentionCheckpointInput): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
}

function compareNewestFirst(a: RetentionCheckpointInput, b: RetentionCheckpointInput): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);
}

export async function selectCheckpointRetentionTasks(
  pool: PgPool,
  options: Required<Pick<CheckpointRetentionRuleOptions, "now">> &
    Pick<CheckpointRetentionRuleOptions, "keep" | "maxUserAgeDays" | "batchSize">,
): Promise<CheckpointRetentionTaskCandidate[]> {
  const keep = Math.max(0, options.keep ?? CHECKPOINT_RETENTION_PER_TASK);
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_CHECKPOINT_RETENTION_TASK_BATCH_SIZE);
  const userCutoff = checkpointUserCutoffDate(options.maxUserAgeDays ?? null, options.now());
  const result = await pool.query<{
    task_id: string;
    auto_prunable_count: number | string;
    user_prunable_count: number | string;
  }>(
    `WITH task_scopes AS (
       SELECT t.id AS task_id,
              CASE
                WHEN p.workspace_model_enabled IS TRUE AND t.project_id IS NOT NULL
                  THEN 'project:' || t.project_id::text
                ELSE 'task:' || t.id::text
              END AS retention_scope
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
     ),
     active_scopes AS (
       SELECT DISTINCT scope.retention_scope
         FROM task_scopes scope
         JOIN agent_sessions s ON s.task_id = scope.task_id
        WHERE s.status = ANY($3::text[])
     ),
     auto_counts AS (
       SELECT MIN(scope.task_id::text)::uuid AS task_id,
              scope.retention_scope,
              (COUNT(*) - $1::int)::int AS auto_prunable_count
         FROM checkpoints c
         JOIN task_scopes scope ON scope.task_id = c.task_id
        WHERE c.triggered_by <> 'user'
        GROUP BY scope.retention_scope
       HAVING COUNT(*) > $1::int
     ),
     user_ranked AS (
       SELECT c.task_id,
              scope.retention_scope,
              c.created_at,
              ROW_NUMBER() OVER (PARTITION BY c.task_id ORDER BY c.created_at DESC, c.id DESC) AS user_rank
         FROM checkpoints c
         JOIN task_scopes scope ON scope.task_id = c.task_id
        WHERE c.triggered_by = 'user'
     ),
     user_counts AS (
       SELECT task_id, retention_scope, COUNT(*)::int AS user_prunable_count
         FROM user_ranked
        WHERE $2::timestamptz IS NOT NULL
          AND user_rank > 1
          AND created_at < $2::timestamptz
        GROUP BY task_id, retention_scope
     ),
     raw_candidates AS (
       SELECT task_id, retention_scope, auto_prunable_count, 0::int AS user_prunable_count
         FROM auto_counts
       UNION ALL
       SELECT task_id, retention_scope, 0::int AS auto_prunable_count, user_prunable_count
         FROM user_counts
     ),
     candidates AS (
       SELECT task_id,
              retention_scope,
              SUM(auto_prunable_count)::int AS auto_prunable_count,
              SUM(user_prunable_count)::int AS user_prunable_count
         FROM raw_candidates
        GROUP BY task_id, retention_scope
     )
     SELECT task_id, auto_prunable_count, user_prunable_count
       FROM candidates c
      WHERE c.retention_scope NOT IN (SELECT retention_scope FROM active_scopes)
      ORDER BY (auto_prunable_count + user_prunable_count) DESC, task_id ASC
      LIMIT $4::int`,
    [keep, userCutoff, [...ACTIVE_CHECKPOINT_SWEEP_SESSION_STATUSES], batchSize],
  );
  return result.rows.map((row) => ({
    taskId: row.task_id,
    autoPrunableCount: Number(row.auto_prunable_count),
    userPrunableCount: Number(row.user_prunable_count),
  }));
}

export async function selectPrunableUserCheckpoints(
  pool: PgPool,
  taskId: string,
  cutoff: Date | null,
): Promise<CheckpointSnapshotRef[]> {
  if (!cutoff) return [];
  const result = await pool.query<CheckpointSnapshotRef>(
    `SELECT id, cwd_snapshot_path
       FROM (
         SELECT id,
                cwd_snapshot_path,
                created_at,
                ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC, id DESC) AS user_rank
           FROM checkpoints
          WHERE task_id = $1
            AND triggered_by = 'user'
       ) ranked
      WHERE user_rank > 1
        AND created_at < $2
      ORDER BY created_at ASC, id ASC`,
    [taskId, cutoff],
  );
  return result.rows;
}

export async function isCheckpointRetentionTaskActive(pool: PgPool, taskId: string): Promise<boolean> {
  const result = await pool.query<{ status: string }>(
    `WITH requested_task AS (
       SELECT t.id AS task_id,
              t.project_id,
              COALESCE(p.workspace_model_enabled, false) AS project_scoped
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1
     )
     SELECT s.status
       FROM agent_sessions s
       JOIN tasks session_task ON session_task.id = s.task_id
       CROSS JOIN requested_task requested
      WHERE (
        (requested.project_scoped AND session_task.project_id = requested.project_id)
        OR
        (NOT requested.project_scoped AND session_task.id = requested.task_id)
      )`,
    [taskId],
  );
  return isTaskActiveForCheckpointSweep(result.rows.map((row) => row.status));
}

export async function runCheckpointRetentionSweep(
  pool: PgPool,
  options: CheckpointRetentionRuleOptions = {},
): Promise<CheckpointRetentionSweepResult> {
  const keep = options.keep ?? CHECKPOINT_RETENTION_PER_TASK;
  const now = options.now ?? (() => new Date());
  const nowDate = now();
  const candidates = await selectCheckpointRetentionTasks(pool, { ...options, keep, now: () => nowDate });
  const userCutoff = checkpointUserCutoffDate(options.maxUserAgeDays ?? null, nowDate);
  let checkpointsPruned = 0;
  let failures = 0;
  let bytesFreed = 0;

  for (const candidate of candidates) {
    try {
      if (await isCheckpointRetentionTaskActive(pool, candidate.taskId)) {
        continue;
      }

      if (candidate.autoPrunableCount > 0) {
        const selected = await selectPrunableCheckpoints(pool, candidate.taskId, keep);
        const result = await deleteCheckpointSnapshotsAndRows(pool, selected, {
          artifactsRoot: options.artifactsRoot,
        });
        checkpointsPruned += result.deleted;
        failures += result.failed;
        bytesFreed += result.bytesFreed;
      }

      if (candidate.userPrunableCount > 0 && userCutoff) {
        const selected = await selectPrunableUserCheckpoints(pool, candidate.taskId, userCutoff);
        const result = await deleteCheckpointSnapshotsAndRows(pool, selected, {
          artifactsRoot: options.artifactsRoot,
        });
        checkpointsPruned += result.deleted;
        failures += result.failed;
        bytesFreed += result.bytesFreed;
      }
    } catch (err) {
      failures += 1;
      log.warn("checkpoint retention task sweep failed; leaving it for the next cycle", {
        task_id: candidate.taskId,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    }
  }

  return {
    tasksScanned: candidates.length,
    checkpointsPruned,
    failures,
    bytesFreed,
  };
}

export function createCheckpointRetentionRule(
  pool: PgPool,
  options: CheckpointRetentionRuleOptions = {},
): StorageSweepRule {
  return {
    name: "checkpoint-retention",
    async sweep() {
      const result = await runCheckpointRetentionSweep(pool, options);
      if (result.failures > 0) {
        log.warn("checkpoint retention sweep left failures for next cycle", {
          failures: result.failures,
          tasks_scanned: result.tasksScanned,
        });
      }
      return result;
    },
  };
}
