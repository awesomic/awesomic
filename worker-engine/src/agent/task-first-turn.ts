import type { PgPool } from "@/db/pool.ts";

type Queryable = Pick<PgPool, "query">;

/**
 * True while no turn of the task has ever been queued: every session is idle (or
 * archived) with `turn_count = 0`, no lifecycle row and no agent row. A project-chat
 * post leaves an agent note and queues its delivery without a claim, so that note
 * counts as started. Seeds a task is created with stay first-turn: a Trends copy's
 * user row and a Duplicate's system recap. It holds for each way a task
 * starts: `POST /tasks` (no session yet), a Trends copy (an idle session with a seeded
 * user row) and a Talent brief (an idle `human_briefing` session). The session states
 * are an admit-list, so a status added later counts as "already started".
 * `$1` is the task id.
 */
export const TASK_FIRST_TURN_SQL = `NOT EXISTS (
  SELECT 1
    FROM agent_sessions s
   WHERE s.task_id = $1
     AND (
       s.status NOT IN ('idle', 'archived')
       OR s.turn_count > 0
       OR EXISTS (
         SELECT 1 FROM agent_messages m
          WHERE m.session_id = s.id AND (m.message_type = 'lifecycle' OR m.role = 'assistant')
       )
     )
)`;

export async function isTaskFirstTurn(queryable: Queryable, taskId: string): Promise<boolean> {
  const result = await queryable.query<{ first_turn: boolean }>(`SELECT ${TASK_FIRST_TURN_SQL} AS first_turn`, [
    taskId,
  ]);
  return result.rows[0]?.first_turn === true;
}
