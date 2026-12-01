import type { PgPool } from "@/db/pool.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import { NotFoundError } from "@/shared/errors.ts";
import { dualWriteTaskWorkItem } from "@/tasks/work-item-dual-write.ts";

export interface VideoProjectAgentTaskBinding {
  taskId: string;
  created: boolean;
}

/**
 * Return the one durable agent task bound to a Video Studio project, creating
 * it when needed. The transaction-scoped advisory lock serializes first-open
 * races without leaving orphan tasks behind.
 */
export async function getOrCreateVideoProjectAgentTask(
  pool: PgPool,
  input: {
    videoProjectId: string;
    teamId: string;
    createdBy: string;
  },
): Promise<VideoProjectAgentTaskBinding> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [input.videoProjectId]);

    const project = await client.query<{ title: string; team_id: string; owner: string; creator_keeps_chat: boolean }>(
      `SELECT title, team_id, creator_keeps_chat,
              CASE WHEN creator_keeps_chat THEN created_by ELSE $2::uuid END::text AS owner
         FROM (
           -- A creator whose team group sees only their own work could not open a
           -- canvas chat someone else started, so theirs stays with them, whoever
           -- opens the video first.
           SELECT vp.title, vp.team_id, vp.created_by,
                  (vp.created_by IS NOT NULL AND ${viewerScopeSql("vp.team_id", "vp.created_by")} = 'own')
                    AS creator_keeps_chat
             FROM video_projects vp WHERE vp.id = $1 FOR SHARE OF vp
         ) video`,
      [input.videoProjectId, input.createdBy],
    );
    const projectRow = project.rows[0];
    if (!projectRow || projectRow.team_id !== input.teamId) {
      throw new NotFoundError("video_project", "not_found");
    }

    const existing = await client.query<{ task_id: string; reusable: boolean }>(
      `SELECT binding.task_id,
              (bound.created_by IS NOT DISTINCT FROM $2::uuid OR NOT $3::boolean) AS reusable
         FROM video_project_agent_tasks binding
         JOIN tasks bound ON bound.id = binding.task_id
        WHERE binding.video_project_id = $1`,
      [input.videoProjectId, projectRow.owner, projectRow.creator_keeps_chat],
    );
    const existingTaskId = existing.rows[0]?.task_id;
    if (existingTaskId && existing.rows[0]?.reusable) {
      await client.query("COMMIT");
      return { taskId: existingTaskId, created: false };
    }
    // A canvas chat someone else opened before the creator's group saw only their own
    // work is one the video's creator can no longer open: point the canvas at a chat of their own. The
    // old chat stays where it is, with the person who started it.
    if (existingTaskId) {
      await client.query(`DELETE FROM video_project_agent_tasks WHERE video_project_id = $1`, [input.videoProjectId]);
    }

    const previousChat = await client.query<{ task_id: string }>(
      `SELECT s.task_id
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
         JOIN agent_messages m ON m.session_id = s.id AND m.role = 'user'
         LEFT JOIN video_project_agent_tasks binding ON binding.task_id = s.task_id
        WHERE t.team_id = $1
          AND s.status <> 'archived'
          AND binding.task_id IS NULL
          AND m.content->'videoContext'->>'videoProjectId' = $2
          AND (t.created_by = $3::uuid OR NOT $4::boolean)
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1`,
      [input.teamId, input.videoProjectId, projectRow.owner, projectRow.creator_keeps_chat],
    );
    const previousTaskId = previousChat.rows[0]?.task_id;
    if (previousTaskId) {
      await client.query(
        `INSERT INTO video_project_agent_tasks (video_project_id, task_id)
         VALUES ($1, $2)`,
        [input.videoProjectId, previousTaskId],
      );
      await client.query("COMMIT");
      return { taskId: previousTaskId, created: false };
    }

    const taskId = crypto.randomUUID();
    await client.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, $2, $3, $4, NULL)`,
      [taskId, `${projectRow.title} · Agent Canvas`, input.teamId, projectRow.owner],
    );
    await dualWriteTaskWorkItem(client, taskId, { createdVia: "agent" });
    await client.query(
      `INSERT INTO video_project_agent_tasks (video_project_id, task_id)
       VALUES ($1, $2)`,
      [input.videoProjectId, taskId],
    );
    await client.query("COMMIT");
    return { taskId, created: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
