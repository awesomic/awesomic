import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const down = await Bun.file("src/db/migrations/344-project-chat-held-posts.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("344 project chat held posts migration", () => {
  test("drops what it adds", () => {
    expect(down).toContain("DROP TABLE IF EXISTS project_chat_held_posts");
  });

  test.skipIf(!DB_REACHABLE)("a held post goes with either chat", async () => {
    const client = await (await getTestPool()).connect();
    try {
      await client.query("BEGIN");
      const [source, target] = [randomUUID(), randomUUID()];
      await client.query(`INSERT INTO tasks (id, title) VALUES ($1, 'Source'), ($2, 'Target')`, [source, target]);
      await client.query(
        `INSERT INTO project_chat_held_posts (id, source_task_id, source_message_id, target_task_id, text)
         VALUES ($1, $2, $3, $4, 'Ship blue.')`,
        [randomUUID(), source, randomUUID(), target],
      );
      await client.query(`DELETE FROM tasks WHERE id = $1`, [target]);
      expect(
        (await client.query(`SELECT 1 FROM project_chat_held_posts WHERE source_task_id = $1`, [source])).rowCount,
      ).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
