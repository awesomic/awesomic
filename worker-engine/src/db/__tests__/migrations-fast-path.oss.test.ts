import { afterAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, migrationsAlreadyApplied, teardownPool } from "../../__tests__/setup.ts";
import { MIGRATIONS_TABLE } from "../migrate.ts";

const DB_AVAILABLE = await isDbReachable();

afterAll(async () => {
  if (DB_AVAILABLE) await teardownPool();
});

describe.skipIf(!DB_AVAILABLE)("test template fast path", () => {
  test("recognises the table the migration runner really writes", async () => {
    const pool = await getTestPool();
    expect(MIGRATIONS_TABLE).toBe("_migrations");
    expect(await migrationsAlreadyApplied(pool, MIGRATIONS_TABLE)).toBe(true);
    // The old fast path looked for `migrations`, which nothing creates, so it never hit.
    expect(await migrationsAlreadyApplied(pool, "migrations")).toBe(false);
  });
});
