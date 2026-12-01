import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/416-team-plan-requests-kind.sql").text();
const DOWN = await Bun.file("src/db/migrations/416-team-plan-requests-kind.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("416 team_plan_requests.kind migration", () => {
  test.skipIf(!DB_REACHABLE)("keeps existing requests as agent asks, admits talent, refuses others", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `team_plan_requests_416_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      const table = `"${schema}".team_plan_requests`;
      await client.query(`CREATE TABLE ${table} (id UUID PRIMARY KEY DEFAULT gen_random_uuid())`);
      await client.query(`INSERT INTO ${table} DEFAULT VALUES`);
      await client.query(UP.replace("ALTER TABLE team_plan_requests", `ALTER TABLE ${table}`));
      await client.query(`INSERT INTO ${table} (kind) VALUES ('talent')`);
      const rows = await client.query<{ kind: string }>(`SELECT kind FROM ${table} ORDER BY kind`);
      expect(rows.rows.map((row) => row.kind)).toEqual(["agent", "talent"]);

      await client.query("SAVEPOINT bad_kind");
      const refused = await client.query(`INSERT INTO ${table} (kind) VALUES ('human')`).then(
        () => null,
        (error: { code?: string }) => error.code,
      );
      await client.query("ROLLBACK TO SAVEPOINT bad_kind");
      expect(refused).toBe("23514");

      await client.query(DOWN.replace("ALTER TABLE team_plan_requests", `ALTER TABLE ${table}`));
      const column = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'team_plan_requests' AND column_name = 'kind'`,
        [schema],
      );
      expect(column.rows).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
