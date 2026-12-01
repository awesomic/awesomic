import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/419-chat-v1-all-teams.sql").text();
const DOWN = await Bun.file("src/db/migrations/419-chat-v1-all-teams.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("419 chat_v1 for all teams migration", () => {
  test.skipIf(!DB_REACHABLE)(
    "turns chats on for unflagged teams, keeps explicit values, defaults new teams on",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `chat_v1_419_${randomUUID().replaceAll("-", "")}`;
      const table = `"${schema}".teams`;
      const scoped = (sql: string) =>
        sql.replaceAll("TABLE teams", `TABLE ${table}`).replaceAll("UPDATE teams", `UPDATE ${table}`);
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(
          `CREATE TABLE ${table} (name TEXT PRIMARY KEY, feature_flags JSONB NOT NULL DEFAULT '{"projects": true}'::jsonb)`,
        );
        await client.query(
          `INSERT INTO ${table} (name, feature_flags) VALUES
          ('plain', '{"projects": true}'), ('empty', '{}'), ('on', '{"chat_v1": true}'), ('off', '{"chat_v1": false, "custom_proxy": true}')`,
        );

        await client.query(scoped(UP));
        await client.query(`INSERT INTO ${table} (name) VALUES ('signup')`);
        const rows = await client.query<{ name: string; feature_flags: Record<string, unknown> }>(
          `SELECT name, feature_flags FROM ${table} ORDER BY name`,
        );
        expect(Object.fromEntries(rows.rows.map((r) => [r.name, r.feature_flags]))).toEqual({
          empty: { chat_v1: true },
          off: { chat_v1: false, custom_proxy: true },
          on: { chat_v1: true },
          plain: { projects: true, chat_v1: true },
          signup: { projects: true, chat_v1: true },
        });

        await client.query(scoped(DOWN));
        await client.query(`INSERT INTO ${table} (name) VALUES ('after-down')`);
        const after = await client.query(`SELECT feature_flags FROM ${table} WHERE name = 'after-down'`);
        expect(after.rows[0].feature_flags).toEqual({ projects: true });
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
