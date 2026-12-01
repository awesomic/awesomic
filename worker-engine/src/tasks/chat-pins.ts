import type { PgPool } from "@/db/pool.ts";

/** The chats among `taskIds` this person starred. A star is personal: it never reflects anyone else's. */
export async function loadPinnedTaskIds(
  pool: Pick<PgPool, "query">,
  taskIds: readonly string[],
  userId: string,
): Promise<Set<string>> {
  const ids = Array.from(new Set(taskIds));
  if (ids.length === 0) return new Set();
  const result = await pool.query<{ task_id: string }>(
    `SELECT task_id FROM chat_pins WHERE user_id = $1 AND task_id = ANY($2::uuid[])`,
    [userId, ids],
  );
  return new Set(result.rows.map((row) => row.task_id));
}

/** Star or unstar a chat for one person. Both directions are idempotent. */
export async function setChatPinned(
  pool: Pick<PgPool, "query">,
  input: { userId: string; taskId: string; pinned: boolean },
): Promise<void> {
  if (input.pinned) {
    await pool.query(
      `INSERT INTO chat_pins (user_id, task_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, task_id) DO NOTHING`,
      [input.userId, input.taskId],
    );
    return;
  }
  await pool.query(`DELETE FROM chat_pins WHERE user_id = $1 AND task_id = $2`, [input.userId, input.taskId]);
}
