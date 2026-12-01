import { turnPayerTeamIdSql } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import type { UsageType } from "@/monitoring/usage-store.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("video-usage-recording");

/** Prefix of the `usage_records.idempotency_key` written for a Video Studio job. */
export const VIDEO_JOB_USAGE_KEY_PREFIX = "video_generation_job:";

/**
 * Idempotency key for one Video Studio generation job. A job re-claimed after a
 * lease expiry, or completed twice by a re-poll, must bill the team once.
 */
export function videoJobUsageKey(jobId: string): string {
  return `${VIDEO_JOB_USAGE_KEY_PREFIX}${jobId}`;
}

/**
 * Job types that spend provider money and the `usage_records.type` they bill as.
 * `export` (local ffmpeg) and `review` (the reviewer returns no usage) are
 * deliberately absent.
 */
const USAGE_TYPE_BY_JOB_TYPE: Readonly<Record<string, UsageType>> = {
  image: "image_gen",
  video: "video_gen",
};

/**
 * Sessions of the agent chat bound to a Video Studio project, live chat first.
 * The whole list scopes the idempotency probe so a job that completed against an
 * older session is still seen as recorded.
 */
const PROJECT_SESSIONS_SQL = `SELECT s.id AS session_id
     FROM video_project_agent_tasks binding
     JOIN agent_sessions s ON s.task_id = binding.task_id
    WHERE binding.video_project_id = $1
    ORDER BY (s.status <> 'archived') DESC, s.created_at DESC, s.id DESC`;

/** Postgres unique_violation — the idempotency index rejected a duplicate bill. */
const UNIQUE_VIOLATION = "23505";

/**
 * Same SELECT-from-source idiom as `usage-store.insert`: `user_id` and `team_id`
 * come off the attached session, never from the caller. `user_id` is the author of
 * the job's turn — the session's last user message before the job was queued — else
 * the task creator (node-graph jobs record no session or requester); `team_id` is
 * the team that turn was admitted against, recorded on its message, else that
 * person's paying team for the chat now (`turnPayerTeamIdSql`). A job can finish
 * long after its turn, so the live rule alone could bill another team by then.
 *
 * The `NOT EXISTS` probe only skips the common re-poll cheaply; two workers
 * racing after a lease expiry can both pass it. `idx_usage_records_generation_idempotency`
 * (migration 176) is what actually makes double-billing impossible.
 */
const INSERT_USAGE_SQL = `INSERT INTO usage_records (
       session_id, user_id, team_id, type, model,
       input_tokens, output_tokens, cost_usd, cost_usd_source,
       raw_usage_json, idempotency_key
     )
     SELECT $1, COALESCE(turn.user_id, t.created_by),
            ${turnPayerTeamIdSql("t", "COALESCE(turn.user_id, t.created_by)", "turn.message_id")}, $2, $3,
            0, 0, $4, 'provider', $5::jsonb, $6
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
       LEFT JOIN LATERAL (
         SELECT author.id AS user_id, m.id AS message_id
           FROM video_generation_jobs job
           JOIN agent_messages m ON m.session_id = job.session_id
           JOIN users author ON author.id::text = m.content->'author'->>'id'
          WHERE job.id = $8::uuid AND m.role = 'user' AND m.created_at <= job.created_at
          ORDER BY m.seq DESC
          LIMIT 1
       ) turn ON TRUE
      WHERE s.id = $1
        AND NOT EXISTS (
          SELECT 1 FROM usage_records prior
           WHERE prior.idempotency_key = $6
             AND prior.session_id = ANY($7::uuid[])
        )
     RETURNING id`;

export type VideoJobUsageSkipReason =
  | "unbillable_job_type"
  | "no_provider_cost"
  | "no_model"
  | "no_agent_session"
  | "already_recorded"
  | "write_failed";

export type VideoJobUsageResult = { recorded: true } | { recorded: false; reason: VideoJobUsageSkipReason };

export interface VideoJobUsageInput {
  jobId: string;
  videoProjectId?: string | null;
  projectId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  jobType: string;
  model: string | null;
  /** Provider-reported spend; `undefined` for jobs that cost nothing upstream. */
  costUsd: number | undefined;
}

/**
 * Bill one completed Video Studio generation into `usage_records`, the table
 * /admin usage, the team budget, and the per-user monthly cap all read. Without
 * this the spend lives only in `video_generation_jobs.cost_usd`, which nothing
 * under `monitoring/` queries.
 *
 * Never throws: this is telemetry attached to work the provider has already
 * charged for, so a failure here must not fail the job (AGENTS.md § Conditional gotchas).
 */
export async function recordVideoJobUsage(pool: PgPool, input: VideoJobUsageInput): Promise<VideoJobUsageResult> {
  const type = USAGE_TYPE_BY_JOB_TYPE[input.jobType];
  if (!type) return { recorded: false, reason: "unbillable_job_type" };
  if (input.costUsd === undefined || !Number.isFinite(input.costUsd) || input.costUsd <= 0) {
    return { recorded: false, reason: "no_provider_cost" };
  }
  if (!input.model) {
    log.warn("video generation cost not billed — job has no model", { job_id: input.jobId, job_type: input.jobType });
    return { recorded: false, reason: "no_model" };
  }

  const idempotencyKey = videoJobUsageKey(input.jobId);
  try {
    const sessionIds = input.sessionId
      ? [input.sessionId]
      : input.taskId
        ? (
            await pool.query<{ session_id: string }>(
              `SELECT id AS session_id FROM agent_sessions WHERE task_id = $1 ORDER BY created_at DESC, id DESC`,
              [input.taskId],
            )
          ).rows.map((row) => row.session_id)
        : input.projectId
          ? (
              await pool.query<{ session_id: string }>(
                `SELECT s.id AS session_id FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = $1 ORDER BY (s.status <> 'archived') DESC, s.created_at DESC, s.id DESC`,
                [input.projectId],
              )
            ).rows.map((row) => row.session_id)
          : (await pool.query<{ session_id: string }>(PROJECT_SESSIONS_SQL, [input.videoProjectId])).rows.map(
              (row) => row.session_id,
            );
    const sessionId = sessionIds[0];
    if (!sessionId) {
      log.warn("video generation cost not billed — project has no agent session", {
        job_id: input.jobId,
        video_project_id: input.videoProjectId ?? null,
        project_id: input.projectId ?? null,
        cost_usd: input.costUsd,
      });
      return { recorded: false, reason: "no_agent_session" };
    }

    const rawUsageJson = JSON.stringify({
      video_generation_job_id: input.jobId,
      ...(input.videoProjectId ? { video_project_id: input.videoProjectId } : {}),
      ...(input.projectId ? { project_id: input.projectId } : {}),
      job_type: input.jobType,
    });
    const inserted = await pool.query(INSERT_USAGE_SQL, [
      sessionId,
      type,
      input.model,
      input.costUsd,
      rawUsageJson,
      idempotencyKey,
      sessionIds,
      input.jobId,
    ]);
    if (inserted.rowCount === 0) return { recorded: false, reason: "already_recorded" };
    return { recorded: true };
  } catch (error) {
    if (isUniqueViolation(error)) return { recorded: false, reason: "already_recorded" };
    log.warn("video generation usage record failed", {
      job_id: input.jobId,
      video_project_id: input.videoProjectId,
      cost_usd: input.costUsd,
      error: String(error),
    });
    return { recorded: false, reason: "write_failed" };
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === UNIQUE_VIOLATION;
}
