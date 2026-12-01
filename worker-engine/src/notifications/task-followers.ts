import type { PgPool } from "@/db/pool.ts";
import { authorizeTaskAccess, type TaskAccessSeed } from "@/projects/collaboration.ts";

interface TaskFollowerContextRow {
  user_id: string;
  user_role: string;
  team_id: string | null;
  team_role: string | null;
}

export async function loadTaskFollowingById(
  pool: PgPool,
  taskIds: readonly string[],
  userId: string,
): Promise<Map<string, boolean>> {
  const ids = Array.from(new Set(taskIds));
  if (ids.length === 0) return new Map();
  const result = await pool.query<{ task_id: string; following: boolean }>(
    `SELECT task_id, following
       FROM task_notification_followers
      WHERE user_id = $1 AND task_id = ANY($2::uuid[])`,
    [userId, ids],
  );
  return new Map(result.rows.map((row) => [row.task_id, row.following]));
}

/** Takes a pool or a transaction client, so a caller can follow inside the transaction that writes the task. */
export async function setTaskFollowing(
  pool: Pick<PgPool, "query">,
  input: { userId: string; taskId: string; following: boolean },
): Promise<void> {
  await pool.query(
    `INSERT INTO task_notification_followers (user_id, task_id, following, source)
     VALUES ($1, $2, $3, 'explicit')
     ON CONFLICT (user_id, task_id) DO UPDATE
       SET following = EXCLUDED.following,
           source = 'explicit',
           updated_at = NOW()`,
    [input.userId, input.taskId, input.following],
  );
}

/**
 * Records a person who wrote in a task as a participation follower, inside the caller's
 * transaction. The same row migration 218's `agent_messages` trigger writes, made explicit by the
 * routes that write a person's line themselves: `ON CONFLICT DO NOTHING`, so it never overrides an
 * explicit Unfollow (which `setTaskFollowing` would).
 */
export async function recordTaskParticipant(
  pool: Pick<PgPool, "query">,
  input: { userId: string; taskId: string },
): Promise<void> {
  await pool.query(
    `INSERT INTO task_notification_followers (user_id, task_id, following, source)
     VALUES ($1, $2, TRUE, 'participation')
     ON CONFLICT (user_id, task_id) DO NOTHING`,
    [input.userId, input.taskId],
  );
}

/**
 * Resolve enabled followers against current task access. A historical follower
 * row never keeps delivery authority after project/team access is revoked.
 */
export async function loadAccessibleTaskFollowerIds(
  pool: PgPool,
  taskId: string,
  task: TaskAccessSeed,
): Promise<string[]> {
  const result = await pool.query<TaskFollowerContextRow>(
    `SELECT f.user_id,
            u.role AS user_role,
            u.team_id,
            m.role AS team_role
       FROM task_notification_followers f
       JOIN users u ON u.id = f.user_id
       LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = u.team_id
      WHERE f.task_id = $1 AND f.following = TRUE
      ORDER BY f.user_id`,
    [taskId],
  );
  return filterTaskAccess(pool, task, result.rows);
}

/**
 * Of the given users, the ones who can view the task right now, in id order.
 * Unknown ids drop out. Used for people tagged in a message, who get access
 * from the project or team rules only — a mention never grants it.
 */
export async function loadUsersWithTaskAccess(
  pool: PgPool,
  task: TaskAccessSeed,
  userIds: readonly string[],
): Promise<string[]> {
  const ids = Array.from(new Set(userIds));
  if (ids.length === 0) return [];
  const result = await pool.query<TaskFollowerContextRow>(
    `SELECT u.id AS user_id,
            u.role AS user_role,
            u.team_id,
            m.role AS team_role
       FROM users u
       LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = u.team_id
      WHERE u.id = ANY($1::uuid[])
      ORDER BY u.id`,
    [ids],
  );
  return filterTaskAccess(pool, task, result.rows);
}

async function filterTaskAccess(
  pool: PgPool,
  task: TaskAccessSeed,
  rows: readonly TaskFollowerContextRow[],
): Promise<string[]> {
  const accessible: string[] = [];
  for (const row of rows) {
    if (
      await authorizeTaskAccess(pool, task, {
        userId: row.user_id,
        userRole: row.user_role,
        teamId: row.team_id,
        teamRole: row.team_role,
      })
    ) {
      accessible.push(row.user_id);
    }
  }
  return accessible;
}
