import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const base = await Bun.file("src/db/migrations/337-team-agent-plans.sql").text();
const up = await Bun.file("src/db/migrations/353-team-plan-changes-requested.sql").text();
const down = await Bun.file("src/db/migrations/353-team-plan-changes-requested.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("350 team plan changes requested migration", () => {
  test("adds one column and leaves every other column of the table alone", () => {
    expect(up).toContain("ADD COLUMN IF NOT EXISTS requested_changes");
    // The whole point is a value beside `changes`, not a replacement for it: the
    // planner's expanded batch is still what gets applied.
    expect(up).not.toMatch(/DROP COLUMN|ALTER COLUMN|RENAME/);
    expect(down).toContain("DROP COLUMN IF EXISTS requested_changes");
    expect(down).not.toMatch(/^DROP TABLE/m);
  });

  test("defaults to an empty array, so a row written before this column cannot be replayed against", () => {
    expect(up).toContain("NOT NULL DEFAULT '[]'::jsonb");
  });

  async function inScratchSchema(fn: (client: PgClient, teamId: string) => Promise<void>): Promise<void> {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `plans_350_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(base);
      await client.query(up);
      const teamId = (await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id")).rows[0]!.id;
      await fn(client, teamId);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  const insert = `INSERT INTO team_plan_changes (team_id, idempotency_key, status, changes, target_counts, charges, amount_cents, requested_changes)
                  VALUES ($1, 'k', 'pending', '[]'::jsonb, '{}'::jsonb, '[]'::jsonb, 0, $2::jsonb)`;

  test.skipIf(!DB_REACHABLE)("accepts an array of pairs and refuses anything else", async () => {
    await inScratchSchema(async (client, teamId) => {
      const pairs = JSON.stringify([
        { user_id: "u1", tier: "pro" },
        { user_id: "u2", tier: "light" },
      ]);
      await client.query(insert, [teamId, pairs]);
      const stored = await client.query<{ requested_changes: unknown }>(
        "SELECT requested_changes FROM team_plan_changes WHERE team_id = $1",
        [teamId],
      );
      expect(stored.rows[0]?.requested_changes).toEqual([
        { user_id: "u1", tier: "pro" },
        { user_id: "u2", tier: "light" },
      ]);

      // A CHECK, not a convention: the comparison this column exists for turns a
      // non-array into an empty comparison, which would silently refuse every
      // replay rather than say why.
      await expect(client.query(insert, [teamId, "{}"])).rejects.toThrow();
      await expect(client.query(insert, [teamId, '"nope"'])).rejects.toThrow();
    });
  });

  test.skipIf(!DB_REACHABLE)("a row inserted without the column lands on the empty default", async () => {
    await inScratchSchema(async (client, teamId) => {
      await client.query(
        `INSERT INTO team_plan_changes (team_id, idempotency_key, status, changes, target_counts, charges, amount_cents)
         VALUES ($1, 'legacy', 'pending', '[]'::jsonb, '{}'::jsonb, '[]'::jsonb, 0)`,
        [teamId],
      );
      const stored = await client.query<{ requested_changes: unknown }>(
        "SELECT requested_changes FROM team_plan_changes WHERE team_id = $1",
        [teamId],
      );
      expect(stored.rows[0]?.requested_changes).toEqual([]);
    });
  });
});
