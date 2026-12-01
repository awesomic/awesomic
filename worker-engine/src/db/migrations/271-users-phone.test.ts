import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { getColumnsByName } from "./migration-test-helpers.ts";

const up = readFileSync(new URL("./271-users-phone.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./271-users-phone.down.sql", import.meta.url), "utf8");
const DB_AVAILABLE = await isDbReachable();

describe("271 users.phone migration", () => {
  test("adds an idempotent, nullable phone column", () => {
    expect(up).toContain("ADD COLUMN IF NOT EXISTS phone TEXT");
  });

  test("rolls back safely: refuses to drop while captured phone data exists, then drops", () => {
    // Not a silent destructive rollback — it fails closed when any phone value
    // exists (same guard pattern as 264-vercel-app-domains.down.sql) before it
    // drops the column, so running the documented rollback can't quietly delete
    // captured contact data.
    expect(down).toContain("RAISE EXCEPTION");
    expect(down).toContain("FROM users WHERE phone IS NOT NULL");
    expect(down).toContain("DROP COLUMN IF EXISTS phone");
  });
});

describe.skipIf(!DB_AVAILABLE)("271 users.phone database contract", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("users.phone exists, is text, and is nullable after migrate", async () => {
    const columns = await getColumnsByName(pool, "users");
    const phone = columns.get("phone");
    expect(phone).toBeDefined();
    expect(phone?.data_type).toBe("text");
    expect(phone?.is_nullable).toBe("YES");
  });

  test("the rollback refuses to drop the column while a phone number is stored", async () => {
    // Run the documented rollback inside a transaction that is always rolled
    // back. With a phone present the guard must raise before the DROP, so
    // captured contact data is never silently destroyed.
    await pool.query("BEGIN");
    try {
      await pool.query("INSERT INTO users (email, password_hash, phone) VALUES ($1, $2, $3)", [
        `rollback-guard-${crypto.randomUUID()}@example.com`,
        "x",
        "+1 (415) 555-0100",
      ]);
      await expect(pool.query(down)).rejects.toThrow(/captured phone numbers exist/);
    } finally {
      await pool.query("ROLLBACK");
    }
    // The aborted transaction left the column intact.
    expect((await getColumnsByName(pool, "users")).get("phone")).toBeDefined();
  });

  test("the rollback drops the column once no phone number is stored", async () => {
    // In a transaction with no phone values present, the rollback runs cleanly
    // and removes the column. Rolled back so the schema is left unchanged.
    await pool.query("BEGIN");
    try {
      await pool.query("UPDATE users SET phone = NULL WHERE phone IS NOT NULL");
      await pool.query(down);
      const inTxn = await pool.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'phone'",
      );
      expect(inTxn.rowCount).toBe(0);
    } finally {
      await pool.query("ROLLBACK");
    }
    // Rollback restored the column for the rest of the suite.
    expect((await getColumnsByName(pool, "users")).get("phone")).toBeDefined();
  });
});
