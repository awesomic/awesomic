import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/355-membership-spend-limit.sql").text();
const down = await Bun.file("src/db/migrations/355-membership-spend-limit.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

describe("355 membership spend limit migration", () => {
  test.skipIf(!DB_REACHABLE)("retires admin budgets and refuses to drop team-set limits", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
    const client = await pool.connect();
    const schema = `membership_spend_limit_${randomUUID().replaceAll("-", "")}`;
    const team = randomUUID();
    const member = randomUUID();
    const owner = randomUUID();
    const unmarked = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE memberships (user_id UUID, team_id UUID, role TEXT NOT NULL)");
      await client.query(
        `CREATE TABLE credit_topups (
           user_id UUID, team_id UUID, amount_usd NUMERIC(10, 2), status TEXT,
           created_at TIMESTAMPTZ, is_personal_budget BOOLEAN NOT NULL DEFAULT false
         )`,
      );
      await client.query("INSERT INTO memberships VALUES ($1, $4, 'member'), ($2, $4, 'owner'), ($3, $4, 'member')", [
        member,
        owner,
        unmarked,
        team,
      ]);
      await client.query(
        `INSERT INTO credit_topups VALUES
           ($1, $4, 30, 'completed', '2026-10-01T00:00:00Z', true),
           ($1, $4, 100, 'completed', '2026-10-09T00:00:00Z', true),
           ($1, $4, 500, 'completed', '2026-09-29T00:00:00Z', false),
           ($1, $4, 999, 'pending', '2026-09-01T00:00:00Z', true),
           ($2, $4, 50, 'completed', '2026-10-01T00:00:00Z', true),
           ($3, $4, 25, 'completed', '2026-10-01T00:00:00Z', false)`,
        [member, owner, unmarked, team],
      );

      await client.query(up);
      // Re-applying the migration is safe.
      await client.query(up);

      // Admin-set budgets are retired, not moved: no member starts with a limit.
      const limits = await client.query<{ spend_limit_usd: string | null }>(
        "SELECT DISTINCT spend_limit_usd FROM memberships",
      );
      expect(limits.rows).toEqual([{ spend_limit_usd: null }]);
      // The marker is cleared, so a rolled-back worker caps no one.
      const markers = await client.query<{ is_personal_budget: boolean }>(
        "SELECT DISTINCT is_personal_budget FROM credit_topups",
      );
      expect(markers.rows).toEqual([{ is_personal_budget: false }]);

      await client.query("UPDATE memberships SET spend_limit_usd = 30, spend_limit_since = now() WHERE user_id = $1", [
        member,
      ]);
      await client.query("SAVEPOINT half_limit");
      await expect(
        client.query("UPDATE memberships SET spend_limit_since = NULL WHERE user_id = $1", [member]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT half_limit");
      await client.query("SAVEPOINT negative_limit");
      await expect(
        client.query("UPDATE memberships SET spend_limit_usd = -1 WHERE user_id = $1", [member]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT negative_limit");

      // Dropping the columns would silently uncap the member, so rollback refuses.
      await client.query("SAVEPOINT refused_down");
      await expect(client.query(down)).rejects.toThrow(/team-set spending limits/);
      await client.query("ROLLBACK TO SAVEPOINT refused_down");

      await client.query("UPDATE memberships SET spend_limit_usd = NULL, spend_limit_since = NULL");
      await client.query(down);
      await expect(client.query("SELECT spend_limit_usd FROM memberships")).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});
