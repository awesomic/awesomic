import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/348-apps-chat-sessions.sql").text();
const down = await Bun.file("src/db/migrations/348-apps-chat-sessions.down.sql").text();
const DB_REACHABLE = await isDbReachable();
const HASH = "a".repeat(64);

describe("348 apps chat sessions migration", () => {
  test("creates only this lane's tables, and the down migration drops both", () => {
    expect(up).not.toMatch(/app_interest/);
    expect(down).toContain("DROP TABLE IF EXISTS chat_app_access");
    expect(down).toContain("DROP TABLE IF EXISTS user_app_sessions");
  });

  async function inScratchSchema(fn: (client: PgClient, ids: { user: string; chat: string }) => Promise<void>) {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `apps_323_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query("CREATE TABLE agent_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up);
      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      const chat = (await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id"))
        .rows[0]?.id;
      if (!user || !chat) throw new Error("seed failed");
      await fn(client, { user, chat });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  async function rejects(client: PgClient, sql: string, values: unknown[]): Promise<boolean> {
    await client.query("SAVEPOINT attempt");
    try {
      await client.query(sql, values);
      await client.query("RELEASE SAVEPOINT attempt");
      return false;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      return true;
    }
  }

  const INSERT_SESSION = `INSERT INTO user_app_sessions (agent_session_id, user_id, composio_session_id, toolkits_hash)
                          VALUES ($1, $2, $3, $4)`;

  test.skipIf(!DB_REACHABLE)("one Composio session per chat and person, never shared", async () => {
    await inScratchSchema(async (client, { user, chat }) => {
      expect(await rejects(client, INSERT_SESSION, [chat, user, "trs_1", HASH])).toBe(false);
      expect(await rejects(client, INSERT_SESSION, [chat, user, "trs_2", HASH])).toBe(true);
      const other = (await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id"))
        .rows[0]?.id;
      expect(await rejects(client, INSERT_SESSION, [other, user, "trs_1", HASH])).toBe(true);
      expect(await rejects(client, INSERT_SESSION, [other, user, "trs_3", "not-a-digest"])).toBe(true);
      expect(await rejects(client, INSERT_SESSION, [other, user, "", HASH])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("the switch is one row per chat and person and goes with either", async () => {
    await inScratchSchema(async (client, { user, chat }) => {
      const insert = "INSERT INTO chat_app_access (agent_session_id, user_id) VALUES ($1, $2)";
      expect(await rejects(client, insert, [chat, user])).toBe(false);
      expect(await rejects(client, insert, [chat, user])).toBe(true);
      await client.query(INSERT_SESSION, [chat, user, "trs_1", HASH]);
      await client.query("DELETE FROM agent_sessions WHERE id = $1", [chat]);
      expect((await client.query("SELECT 1 FROM chat_app_access")).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM user_app_sessions")).rowCount).toBe(0);

      const chat2 = (await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id"))
        .rows[0]?.id;
      await client.query(insert, [chat2, user]);
      await client.query(INSERT_SESSION, [chat2, user, "trs_2", HASH]);
      await client.query("DELETE FROM users WHERE id = $1", [user]);
      expect((await client.query("SELECT 1 FROM chat_app_access")).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM user_app_sessions")).rowCount).toBe(0);
    });
  });
});
