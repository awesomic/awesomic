import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/356-team-budgets.sql").text();
const down = await Bun.file("src/db/migrations/356-team-budgets.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

describe("356 team budgets migration", () => {
  test.skipIf(!DB_REACHABLE)("gives joining members the team's new-member budget and rolls back cleanly", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
    const client = await pool.connect();
    const schema = `team_budgets_${randomUUID().replaceAll("-", "")}`;
    const withDefault = randomUUID();
    const withoutDefault = randomUUID();
    const member = randomUUID();
    const admin = randomUUID();
    const owner = randomUUID();
    const preset = randomUUID();
    const existing = randomUUID();
    const plain = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("SET LOCAL TimeZone TO 'UTC'");
      await client.query(
        "CREATE TABLE teams (id UUID PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      );
      // The columns migration 355 added, which the trigger fills.
      await client.query(
        `CREATE TABLE memberships (
           user_id UUID NOT NULL, team_id UUID NOT NULL, role TEXT NOT NULL,
           spend_limit_usd NUMERIC(12, 2), spend_limit_since TIMESTAMPTZ,
           UNIQUE (user_id, team_id)
         )`,
      );
      await client.query("INSERT INTO teams VALUES ($1, 'Workshop'), ($2, 'Customer')", [withDefault, withoutDefault]);
      // Someone already on the team before the default exists.
      await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [
        existing,
        withDefault,
      ]);

      await client.query(up);
      // Re-applying the migration is safe.
      await client.query(up);

      await client.query(
        "UPDATE teams SET new_member_budget_usd = 30, created_at = '2026-09-01T00:00:00Z' WHERE id = $1",
        [withDefault],
      );
      await client.query(
        `INSERT INTO memberships (user_id, team_id, role) VALUES
           ($1, $5, 'member'), ($2, $5, 'admin'), ($3, $5, 'owner'), ($4, $6, 'member')`,
        [member, admin, owner, plain, withDefault, withoutDefault],
      );
      await client.query(
        `INSERT INTO memberships (user_id, team_id, role, spend_limit_usd, spend_limit_since)
         VALUES ($1, $2, 'member', 75, '2026-10-01T00:00:00Z')`,
        [preset, withDefault],
      );
      // A repeated join leaves the existing membership as it was.
      await client.query(
        "INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member') ON CONFLICT (user_id, team_id) DO NOTHING",
        [existing, withDefault],
      );

      const rows = await client.query<{ user_id: string; spend_limit_usd: string | null; has_since: boolean }>(
        "SELECT user_id, spend_limit_usd::text, spend_limit_since IS NOT NULL AS has_since FROM memberships",
      );
      const byUser = new Map(rows.rows.map((row) => [row.user_id, row]));
      expect(byUser.get(member)).toMatchObject({ spend_limit_usd: "30.00", has_since: true });
      expect(byUser.get(admin)).toMatchObject({ spend_limit_usd: "30.00", has_since: true });
      expect(byUser.get(owner)).toMatchObject({ spend_limit_usd: null, has_since: false });
      expect(byUser.get(preset)).toMatchObject({ spend_limit_usd: "75.00", has_since: true });
      expect(byUser.get(existing)).toMatchObject({ spend_limit_usd: null, has_since: false });
      expect(byUser.get(plain)).toMatchObject({ spend_limit_usd: null, has_since: false });

      // The new-member budget is given once per person: it counts everything they have
      // spent in the team since the team began, so leaving and rejoining (through the
      // team's reusable join link, say) does not start a fresh $30.
      const since = async (userId: string) =>
        (
          await client.query<{ since: string }>(
            "SELECT spend_limit_since::text AS since FROM memberships WHERE user_id = $1 AND team_id = $2",
            [userId, withDefault],
          )
        ).rows[0]?.since;
      expect(await since(member)).toBe("2026-09-01 00:00:00+00");
      await client.query("DELETE FROM memberships WHERE user_id = $1 AND team_id = $2", [member, withDefault]);
      await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [
        member,
        withDefault,
      ]);
      expect(await since(member)).toBe("2026-09-01 00:00:00+00");
      // A limit the inserting statement chose keeps its own start.
      expect(await since(preset)).toBe("2026-10-01 00:00:00+00");

      // A budget is positive and carries its start; a cleared one carries neither.
      await client.query("UPDATE teams SET budget_usd = 1000, budget_since = now() WHERE id = $1", [withDefault]);
      for (const [name, sql] of [
        ["budget_without_since", "UPDATE teams SET budget_since = NULL WHERE id = $1"],
        ["zero_budget", "UPDATE teams SET budget_usd = 0 WHERE id = $1"],
        ["zero_new_member_budget", "UPDATE teams SET new_member_budget_usd = 0 WHERE id = $1"],
        ["since_without_budget", "UPDATE teams SET budget_usd = NULL WHERE id = $1"],
      ] as const) {
        await client.query(`SAVEPOINT ${name}`);
        await expect(client.query(sql, [withDefault])).rejects.toThrow();
        await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      }
      await client.query("UPDATE teams SET budget_usd = NULL, budget_since = NULL WHERE id = $1", [withDefault]);

      await client.query(down);
      await expect(client.query("SELECT budget_usd FROM teams")).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
      await pool.end();
    }
  });

  test.skipIf(!DB_REACHABLE)("rollback removes the trigger, its function and the columns", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
    const client = await pool.connect();
    const schema = `team_budgets_down_${randomUUID().replaceAll("-", "")}`;
    const team = randomUUID();
    const member = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE teams (id UUID PRIMARY KEY)");
      await client.query(
        `CREATE TABLE memberships (
           user_id UUID NOT NULL, team_id UUID NOT NULL, role TEXT NOT NULL,
           spend_limit_usd NUMERIC(12, 2), spend_limit_since TIMESTAMPTZ
         )`,
      );
      await client.query(up);
      await client.query("INSERT INTO teams (id, new_member_budget_usd) VALUES ($1, 30)", [team]);
      await client.query(down);

      const leftovers = await client.query<{ kind: string }>(
        `SELECT 'trigger' AS kind FROM pg_trigger
          WHERE tgname = 'trg_memberships_new_member_budget' AND tgrelid = 'memberships'::regclass
         UNION ALL
         SELECT 'function' FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'memberships_apply_new_member_budget' AND n.nspname = $1
         UNION ALL
         SELECT 'column' FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'teams'
            AND column_name IN ('budget_usd', 'budget_since', 'new_member_budget_usd')`,
        [schema],
      );
      expect(leftovers.rows).toEqual([]);
      // Joining after the rollback leaves the member uncapped.
      await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [member, team]);
      const row = await client.query<{ spend_limit_usd: string | null }>(
        "SELECT spend_limit_usd FROM memberships WHERE user_id = $1",
        [member],
      );
      expect(row.rows).toEqual([{ spend_limit_usd: null }]);
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});
