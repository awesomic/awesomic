import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";
import { assertTablesExist, getColumnsByName } from "./migration-test-helpers.ts";

const SQL = await Bun.file("src/db/migrations/379-chat-pins.sql").text();
const DOWN_SQL = await Bun.file("src/db/migrations/379-chat-pins.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("migration 379 — chat pins", () => {
  test("pins the additive, cascading, per-user chat star shape", () => {
    expect(SQL).toContain("CREATE TABLE IF NOT EXISTS chat_pins");
    expect(SQL).toContain("user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE");
    expect(SQL).toContain("task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE");
    expect(SQL).toContain("pinned_at TIMESTAMPTZ NOT NULL DEFAULT now()");
    expect(SQL).toContain("PRIMARY KEY (user_id, task_id)");
    expect(SQL).toContain("CREATE INDEX IF NOT EXISTS idx_chat_pins_task_id ON chat_pins (task_id);");
    expect(DOWN_SQL).toContain("DROP TABLE IF EXISTS chat_pins;");
  });

  test.skipIf(!DB_REACHABLE)("creates exact columns, one star per person and chat, and cascades", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query("DROP TABLE IF EXISTS chat_pins");
      await client.query(SQL);
      // Re-applying is a no-op, so a partially applied local database upgrades cleanly.
      await client.query(SQL);
      expect(await assertTablesExist(client as never, ["chat_pins"])).toEqual(["chat_pins"]);
      const columns = await getColumnsByName(client as never, "chat_pins");
      expect([...columns.entries()]).toEqual(
        expect.arrayContaining([
          ["user_id", { data_type: "uuid", is_nullable: "NO" }],
          ["task_id", { data_type: "uuid", is_nullable: "NO" }],
          ["pinned_at", { data_type: "timestamp with time zone", is_nullable: "NO" }],
        ]),
      );

      const [userId, otherUserId, taskId, otherTaskId] = Array.from({ length: 4 }, () => randomUUID());
      await client.query(
        "INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'test-hash'), ($3, $4, 'test-hash')",
        [userId, `${userId}@example.test`, otherUserId, `${otherUserId}@example.test`],
      );
      await client.query("INSERT INTO tasks (id, title) VALUES ($1, 'Pinned task'), ($2, 'Other pinned task')", [
        taskId,
        otherTaskId,
      ]);
      await client.query("INSERT INTO chat_pins (user_id, task_id) VALUES ($1, $2), ($3, $4)", [
        userId,
        taskId,
        otherUserId,
        otherTaskId,
      ]);

      await client.query("SAVEPOINT chat_pin_duplicate");
      let duplicateError: unknown;
      try {
        await client.query("INSERT INTO chat_pins (user_id, task_id) VALUES ($1, $2)", [userId, taskId]);
      } catch (error) {
        duplicateError = error;
      }
      expect(duplicateError).toMatchObject({ constraint: "chat_pins_pkey" });
      await client.query("ROLLBACK TO SAVEPOINT chat_pin_duplicate");

      await client.query("DELETE FROM users WHERE id = $1", [userId]);
      await client.query("DELETE FROM tasks WHERE id = $1", [otherTaskId]);
      const pins = await client.query("SELECT user_id FROM chat_pins WHERE user_id IN ($1, $2)", [userId, otherUserId]);
      expect(pins.rows).toEqual([]);

      const index = await client.query("SELECT 1 FROM pg_indexes WHERE indexname = 'idx_chat_pins_task_id'");
      expect(index.rowCount).toBe(1);
      await client.query(DOWN_SQL);
      expect(await assertTablesExist(client as never, ["chat_pins"])).toEqual([]);
    });
  });
});
