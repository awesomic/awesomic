import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/313-credit-topup-personal-budget.sql").text();
const down = await Bun.file("src/db/migrations/313-credit-topup-personal-budget.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

describe("313 credit top-up personal budget migration", () => {
  test.skipIf(!DB_REACHABLE)("leaves every existing grant an ordinary top-up and rolls back cleanly", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
    const client = await pool.connect();
    const schema = `credit_topup_budget_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(
        "CREATE TABLE credit_topups (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), granted_by_user_id UUID)",
      );
      await client.query("INSERT INTO credit_topups (granted_by_user_id) VALUES (gen_random_uuid())");
      await client.query(up);
      // A database that applied this change under an earlier filename re-applies it safely.
      await client.query(up);

      const existing = await client.query<{ is_personal_budget: boolean }>(
        "SELECT is_personal_budget FROM credit_topups",
      );
      expect(existing.rows[0]?.is_personal_budget).toBe(false);
      await client.query("SAVEPOINT null_marker");
      await expect(client.query("UPDATE credit_topups SET is_personal_budget = NULL")).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT null_marker");

      await client.query(down);
      await expect(client.query("SELECT is_personal_budget FROM credit_topups")).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});
