import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { recordTaskParticipant, setTaskFollowing } from "../task-followers.ts";

const DB_REACHABLE = await isDbReachable();

describe.skipIf(!DB_REACHABLE)("recordTaskParticipant — real PostgreSQL", () => {
  let pool: PgPool;
  let taskId: string;
  const userIds: string[] = [];

  async function user(): Promise<string> {
    const id = randomUUID();
    userIds.push(id);
    await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
      id,
      `${id}@example.test`,
    ]);
    return id;
  }

  async function row(userId: string) {
    const result = await pool.query<{ following: boolean; source: string }>(
      "SELECT following, source FROM task_notification_followers WHERE user_id = $1 AND task_id = $2",
      [userId, taskId],
    );
    return result.rows;
  }

  beforeAll(async () => {
    pool = await getTestPool();
    const creator = await user();
    taskId = randomUUID();
    await pool.query("INSERT INTO tasks (id, title, created_by) VALUES ($1, 'follow test', $2)", [taskId, creator]);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
  });

  test("someone with no follower row starts following", async () => {
    const userId = await user();
    await recordTaskParticipant(pool, { userId, taskId });
    expect(await row(userId)).toEqual([{ following: true, source: "participation" }]);
  });

  test("an explicit Unfollow stays in force", async () => {
    const userId = await user();
    await setTaskFollowing(pool, { userId, taskId, following: false });
    await recordTaskParticipant(pool, { userId, taskId });
    expect(await row(userId)).toEqual([{ following: false, source: "explicit" }]);
  });

  test("an explicit Follow keeps its source", async () => {
    const userId = await user();
    await setTaskFollowing(pool, { userId, taskId, following: true });
    await recordTaskParticipant(pool, { userId, taskId });
    expect(await row(userId)).toEqual([{ following: true, source: "explicit" }]);
  });
});
