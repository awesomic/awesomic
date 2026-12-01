import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/482-agent-message-feedback.sql").text();
const down = await Bun.file("src/db/migrations/482-agent-message-feedback.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("482 agent message feedback migration", () => {
  test("declares one vote per person and reply, a two-value vote, and cascades from both parents", () => {
    expect(up).toContain("PRIMARY KEY (message_id, user_id)");
    expect(up).toContain("CHECK (vote IN ('up', 'down'))");
    expect(up).toContain("REFERENCES agent_messages(id) ON DELETE CASCADE");
    expect(up).toContain("REFERENCES users(id) ON DELETE CASCADE");
    expect(down).toContain("DROP TABLE IF EXISTS agent_message_feedback");
  });

  test.skipIf(!DB_REACHABLE)("keeps one vote per pair, refuses other votes, cascades, and round-trips", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `feedback_443_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query("CREATE TABLE agent_messages (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up);
      const [{ id: userId }] = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id"))
        .rows as [{ id: string }];
      const [{ id: messageId }] = (
        await client.query<{ id: string }>("INSERT INTO agent_messages DEFAULT VALUES RETURNING id")
      ).rows as [{ id: string }];
      const vote = `INSERT INTO agent_message_feedback (message_id, user_id, vote, result_kind)
                    VALUES ($1, $2, $3, 'website')
                    ON CONFLICT (message_id, user_id) DO UPDATE SET vote = EXCLUDED.vote, updated_at = NOW()`;
      await client.query(vote, [messageId, userId, "up"]);
      await client.query(vote, [messageId, userId, "down"]);
      const rows = await client.query("SELECT vote FROM agent_message_feedback");
      expect(rows.rows).toEqual([{ vote: "down" }]);

      await client.query("SAVEPOINT bad");
      await expect(client.query(vote, [messageId, userId, "meh"])).rejects.toThrow(/agent_message_feedback_vote_check/);
      await client.query("ROLLBACK TO SAVEPOINT bad");

      await client.query("DELETE FROM agent_messages WHERE id = $1", [messageId]);
      expect((await client.query("SELECT 1 FROM agent_message_feedback")).rowCount).toBe(0);

      const [{ id: nextMessage }] = (
        await client.query<{ id: string }>("INSERT INTO agent_messages DEFAULT VALUES RETURNING id")
      ).rows as [{ id: string }];
      await client.query(vote, [nextMessage, userId, "up"]);
      await client.query("DELETE FROM users WHERE id = $1", [userId]);
      expect((await client.query("SELECT 1 FROM agent_message_feedback")).rowCount).toBe(0);

      await client.query(down);
      await client.query(up);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
