import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/334-users-security-claim.sql").text();
const down = await Bun.file("src/db/migrations/334-users-security-claim.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

/** Runs the migration in a throwaway schema holding a `users` table with today's accounts. */
async function withFixture(run: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
  const client = await pool.connect();
  const schema = `users_security_claim_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY, email TEXT NOT NULL)");
    await run(client);
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
    await pool.end();
  }
}

describe("334 users security claim migration", () => {
  test("adds one nullable column and drops it on the way down", () => {
    expect(up).toContain("ADD COLUMN IF NOT EXISTS security_claim_pending_at TIMESTAMPTZ;");
    expect(up).not.toContain("NOT NULL");
    expect(up).not.toContain("UPDATE");
    expect(down).toContain("ALTER TABLE users DROP COLUMN IF EXISTS security_claim_pending_at");
  });

  test.skipIf(!DB_REACHABLE)("leaves every existing account unclaimed, re-applies cleanly and rolls back", async () => {
    await withFixture(async (client) => {
      const id = randomUUID();
      await client.query("INSERT INTO users (id, email) VALUES ($1, 'existing@example.test')", [id]);

      await client.query(up);
      await client.query(up);
      const claimed = await client.query<{ security_claim_pending_at: Date | null }>(
        "SELECT security_claim_pending_at FROM users WHERE id = $1",
        [id],
      );
      expect(claimed.rows[0]?.security_claim_pending_at).toBeNull();

      await client.query(down);
      const columns = await client.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'security_claim_pending_at'`,
      );
      expect(columns.rowCount).toBe(0);
    });
  });
});
