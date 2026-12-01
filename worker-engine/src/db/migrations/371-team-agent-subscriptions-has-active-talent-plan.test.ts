import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/371-team-agent-subscriptions-has-active-talent-plan.sql").text();
const DOWN = await Bun.file("src/db/migrations/371-team-agent-subscriptions-has-active-talent-plan.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("371 team_agent_subscriptions.has_active_talent_plan migration", () => {
  test.skipIf(!DB_REACHABLE)("defaults existing team subscriptions to false and rolls back cleanly", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `team_talent_plan_371_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      const table = `"${schema}".team_agent_subscriptions`;
      await client.query(`CREATE TABLE ${table} (team_id UUID PRIMARY KEY DEFAULT gen_random_uuid())`);
      await client.query(`INSERT INTO ${table} DEFAULT VALUES`);
      await client.query(UP.replace("ALTER TABLE team_agent_subscriptions", `ALTER TABLE ${table}`));
      await client.query(`INSERT INTO ${table} (has_active_talent_plan) VALUES (true)`);
      const rows = await client.query<{ has_active_talent_plan: boolean }>(
        `SELECT has_active_talent_plan FROM ${table} ORDER BY has_active_talent_plan`,
      );
      expect(rows.rows.map((row) => row.has_active_talent_plan)).toEqual([false, true]);

      await client.query(DOWN.replace("ALTER TABLE team_agent_subscriptions", `ALTER TABLE ${table}`));
      const column = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'team_agent_subscriptions' AND column_name = 'has_active_talent_plan'`,
        [schema],
      );
      expect(column.rows).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
