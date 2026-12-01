import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const before = await Bun.file("src/db/migrations/326-shared-credits-split.sql").text();
const up = await Bun.file("src/db/migrations/327-credit-sharing-decisions.sql").text();
const down = await Bun.file("src/db/migrations/327-credit-sharing-decisions.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `credit_sharing_306_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE agent_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE usage_records (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(before);
    await client.query(up);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

async function rejects(client: PgClient, sql: string, params: unknown[]): Promise<boolean> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    return false;
  } catch {
    return true;
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
  }
}

describe("327 credit sharing decisions migration", () => {
  test("drops everything it adds", () => {
    expect(down).toContain("DROP TABLE IF EXISTS team_credit_sharing_history");
    for (const column of ["updated_at", "updated_by", "eligible_checked_at", "decision_state"]) {
      expect(down).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }
  });

  test.skipIf(!DB_REACHABLE)("a team starts pending and a decision is one of three states", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const row = await client.query<{ decision_state: string; eligible_checked_at: Date | null }>(
        "INSERT INTO team_credit_sharing (team_id) VALUES ($1) RETURNING decision_state, eligible_checked_at",
        [team.rows[0]!.id],
      );
      expect(row.rows[0]).toEqual({ decision_state: "pending", eligible_checked_at: null });
      const decide = "UPDATE team_credit_sharing SET decision_state = $2 WHERE team_id = $1";
      expect(await rejects(client, decide, [team.rows[0]!.id, "deferred"])).toBe(false);
      expect(await rejects(client, decide, [team.rows[0]!.id, "later"])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("history names why each row was written and goes with its team", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const teamId = team.rows[0]!.id;
      const log = `INSERT INTO team_credit_sharing_history (team_id, share_percent, decision_state, eligible, reason)
                   VALUES ($1, 30, 'decided', TRUE, $2)`;
      expect(await rejects(client, log, [teamId, "share_changed"])).toBe(false);
      expect(await rejects(client, log, [teamId, "edited"])).toBe(true);
      await client.query("DELETE FROM teams WHERE id = $1", [teamId]);
      expect((await client.query("SELECT 1 FROM team_credit_sharing_history")).rowCount).toBe(0);
    });
  });
});
