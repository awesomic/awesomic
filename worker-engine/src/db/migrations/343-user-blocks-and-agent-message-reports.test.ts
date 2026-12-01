import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up302 = await Bun.file("src/db/migrations/302-content-reports-and-ai-training.sql").text();
const up = await Bun.file("src/db/migrations/343-user-blocks-and-agent-message-reports.sql").text();
const down = await Bun.file("src/db/migrations/343-user-blocks-and-agent-message-reports.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("343 user blocks and agent message reports migration", () => {
  test("declares the block pair, the self-block guard, cascades, and the widened report enum", () => {
    expect(up).toContain("PRIMARY KEY (blocker_id, blocked_id)");
    expect(up).toContain("CHECK (blocker_id <> blocked_id)");
    expect(up.match(/REFERENCES users\(id\) ON DELETE CASCADE/g)).toHaveLength(2);
    expect(up).toContain("target_type IN ('gallery_item', 'user_profile', 'agent_preview', 'agent_message')");
    expect(down).toContain("DELETE FROM content_reports WHERE target_type = 'agent_message'");
    expect(down).toContain("target_type IN ('gallery_item', 'user_profile', 'agent_preview')");
    expect(down).toContain("DROP TABLE IF EXISTS user_blocks");
  });

  test.skipIf(!DB_REACHABLE)("blocks once per pair, refuses a self-block, cascades, and round-trips", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `user_blocks_343_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up302);
      await client.query(up);
      const users = await client.query<{ id: string }>(
        "INSERT INTO users (id) VALUES (DEFAULT), (DEFAULT) RETURNING id",
      );
      const [viewer, creator] = users.rows.map((row) => row.id);
      const block = "INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)";
      await client.query(block, [viewer, creator]);
      await client.query("SAVEPOINT dup");
      await expect(client.query(block, [viewer, creator])).rejects.toThrow(/user_blocks_pkey/);
      await client.query("ROLLBACK TO SAVEPOINT dup");
      await expect(client.query(block, [viewer, viewer])).rejects.toThrow(/user_blocks_no_self_block/);
      await client.query("ROLLBACK TO SAVEPOINT dup");

      await client.query(
        `INSERT INTO content_reports (reporter_id, target_type, target_id, target_owner_id, reason)
         VALUES ($1, 'agent_message', $2, $1, 'other')`,
        [viewer, randomUUID()],
      );
      await client.query(down);
      expect((await client.query("SELECT 1 FROM content_reports")).rowCount).toBe(0);
      await client.query(up);
      await client.query(block, [viewer, creator]);
      await client.query("DELETE FROM users WHERE id = $1", [creator]);
      expect((await client.query("SELECT 1 FROM user_blocks")).rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
