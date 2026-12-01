import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/326-shared-credits-split.sql").text();
const down = await Bun.file("src/db/migrations/326-shared-credits-split.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `credit_split_305_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE agent_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE usage_records (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), cost_usd NUMERIC)");
    await client.query("INSERT INTO usage_records (cost_usd) VALUES (1)");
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

describe("326 shared credits split migration", () => {
  test("drops everything it adds", () => {
    expect(down).toContain("DROP TABLE IF EXISTS credit_pool_holds");
    expect(down).toContain("DROP CONSTRAINT IF EXISTS usage_records_credit_pool_check");
    expect(down).toContain("DROP COLUMN IF EXISTS credit_pool");
    expect(down).toContain("DROP TABLE IF EXISTS team_credit_sharing");
  });

  test.skipIf(!DB_REACHABLE)("existing usage is the client's and new rows name a known pool", async () => {
    await inScratchSchema(async (client) => {
      const existing = await client.query<{ credit_pool: string }>("SELECT credit_pool FROM usage_records");
      expect(existing.rows.map((r) => r.credit_pool)).toEqual(["client"]);
      await client.query("INSERT INTO usage_records (cost_usd, credit_pool) VALUES (1, 'talents')");
      expect(await rejects(client, "INSERT INTO usage_records (cost_usd, credit_pool) VALUES (1, 'talent')", [])).toBe(
        true,
      );
    });
  });

  test.skipIf(!DB_REACHABLE)("a share is 0 to 100 in steps of 10 and starts off", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const teamId = team.rows[0]!.id;
      const row = await client.query<{ share_percent: number; eligible: boolean }>(
        "INSERT INTO team_credit_sharing (team_id) VALUES ($1) RETURNING share_percent, eligible",
        [teamId],
      );
      expect(row.rows[0]).toEqual({ share_percent: 0, eligible: false });
      const setShare = "UPDATE team_credit_sharing SET share_percent = $2 WHERE team_id = $1";
      expect(await rejects(client, setShare, [teamId, 30])).toBe(false);
      expect(await rejects(client, setShare, [teamId, 35])).toBe(true);
      expect(await rejects(client, setShare, [teamId, 110])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("one hold per session, gone with its session", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const session = await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id");
      const hold = "INSERT INTO credit_pool_holds (session_id, team_id, amount_usd) VALUES ($1, $2, $3)";
      await client.query(hold, [session.rows[0]!.id, team.rows[0]!.id, 5]);
      expect(await rejects(client, hold, [session.rows[0]!.id, team.rows[0]!.id, 1])).toBe(true);
      expect(await rejects(client, hold, [randomUUID(), team.rows[0]!.id, -1])).toBe(true);
      await client.query("DELETE FROM agent_sessions WHERE id = $1", [session.rows[0]!.id]);
      expect((await client.query("SELECT 1 FROM credit_pool_holds")).rowCount).toBe(0);
    });
  });
});
