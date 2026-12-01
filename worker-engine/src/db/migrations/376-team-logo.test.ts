import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/376-team-logo.sql").text();
const DOWN = await Bun.file("src/db/migrations/376-team-logo.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("376 teams.logo_url migration", () => {
  test.skipIf(!DB_REACHABLE)("adds a nullable logo_url and rolls back cleanly", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `team_logo_376_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      const table = `"${schema}".teams`;
      await client.query(`CREATE TABLE ${table} (id UUID PRIMARY KEY DEFAULT gen_random_uuid())`);
      await client.query(`INSERT INTO ${table} DEFAULT VALUES`);
      await client.query(UP.replace("ALTER TABLE teams", `ALTER TABLE ${table}`));
      // Idempotent: a re-run at boot must not fail.
      await client.query(UP.replace("ALTER TABLE teams", `ALTER TABLE ${table}`));
      await client.query(`INSERT INTO ${table} (logo_url) VALUES ('/api/teams/x/logo?v=1')`);
      const rows = await client.query<{ logo_url: string | null }>(
        `SELECT logo_url FROM ${table} ORDER BY logo_url NULLS FIRST`,
      );
      expect(rows.rows.map((row) => row.logo_url)).toEqual([null, "/api/teams/x/logo?v=1"]);

      await client.query(DOWN.replace("ALTER TABLE teams", `ALTER TABLE ${table}`));
      const column = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'teams' AND column_name = 'logo_url'`,
        [schema],
      );
      expect(column.rows).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
