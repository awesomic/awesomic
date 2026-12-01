/**
 * Migration 412 — chat_messages.reply_to_message_id.
 *
 * The column is nullable UUID with no foreign key, the up script is replay-safe, and
 * the manual rollback drops only that column.
 */

import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { getColumnsByName } from "./migration-test-helpers.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/412-chat-message-replies.sql`).text();
const DOWN = await Bun.file(`${dir}/412-chat-message-replies.down.sql`).text();
const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("migration 412 — chat message replies", () => {
  test("adds a nullable uuid column without a foreign key, replay-safe", async () => {
    const pool = await getTestPool();
    await pool.query(UP);
    const column = (await getColumnsByName(pool, "chat_messages")).get("reply_to_message_id");
    expect(column).toEqual({ data_type: "uuid", is_nullable: "YES" });
    const fks = await pool.query(
      `SELECT 1 FROM information_schema.key_column_usage k
         JOIN information_schema.table_constraints c ON c.constraint_name=k.constraint_name
        WHERE k.table_name='chat_messages' AND k.column_name='reply_to_message_id' AND c.constraint_type='FOREIGN KEY'`,
    );
    expect(fks.rows).toHaveLength(0);
  });

  test("the rollback drops only the reply column", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(DOWN);
      const columns = await client.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='chat_messages'",
      );
      const names = columns.rows.map((row) => row.column_name);
      expect(names).not.toContain("reply_to_message_id");
      expect(names).toEqual(expect.arrayContaining(["id", "task_id", "body", "metadata", "deleted_at"]));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
