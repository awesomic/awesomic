import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/302-content-reports-and-ai-training.sql").text();
const down = await Bun.file("src/db/migrations/302-content-reports-and-ai-training.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("302 content reports and AI training migration", () => {
  test("declares closed enums, one open report per reporter, and the default-on training flag", () => {
    expect(up).toContain("target_type IN ('gallery_item', 'user_profile', 'agent_preview')");
    expect(up).toContain("reason IN ('spam', 'sexual', 'violence', 'hate', 'copyright', 'other')");
    expect(up).toContain("status IN ('open', 'actioned', 'dismissed')");
    expect(up).toContain("WHERE status = 'open'");
    expect(up).toContain("ai_training_allowed BOOLEAN NOT NULL DEFAULT TRUE");
    expect(up).not.toContain("SET NULL");
    expect(up.match(/REFERENCES users\(id\) ON DELETE CASCADE/g)).toHaveLength(3);
    expect(down).toContain("DROP TABLE IF EXISTS content_reports");
    expect(down).toContain("DROP COLUMN IF EXISTS ai_training_allowed");
  });

  test.skipIf(!DB_REACHABLE)("enforces one open report per reporter and deletes reports with the account", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `content_reports_302_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up);
      const users = await client.query<{ id: string; ai_training_allowed: boolean }>(
        "INSERT INTO users (id) VALUES (DEFAULT), (DEFAULT) RETURNING id, ai_training_allowed",
      );
      const [reporter, owner] = users.rows.map((row) => row.id);
      expect(users.rows.every((row) => row.ai_training_allowed)).toBe(true);
      const insert = `INSERT INTO content_reports (reporter_id, target_type, target_id, target_owner_id, reason)
                      VALUES ($1, 'user_profile', $2, $2, 'spam') RETURNING id`;
      const first = await client.query<{ id: string }>(insert, [reporter, owner]);
      await client.query("SAVEPOINT dup");
      await expect(client.query(insert, [reporter, owner])).rejects.toThrow(/uq_content_reports_open_per_reporter/);
      await client.query("ROLLBACK TO SAVEPOINT dup");
      await client.query("UPDATE content_reports SET status = 'dismissed' WHERE id = $1", [first.rows[0]?.id]);
      await client.query(insert, [reporter, owner]);
      await client.query("DELETE FROM users WHERE id = $1", [owner]);
      const left = await client.query("SELECT 1 FROM content_reports");
      expect(left.rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
