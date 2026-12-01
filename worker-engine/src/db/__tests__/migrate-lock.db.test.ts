/**
 * Several worker processes boot together during a release and each runs the
 * boot migrations. Two concurrent runs against one empty database must apply
 * every file exactly once: the second run waits on the migration lock, then
 * finds nothing pending. Without the lock both runs execute the same files and
 * one fails on the ledger's UNIQUE name or on conflicting DDL.
 */

import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { runMigrations } from "../migrate.ts";

const DB_REACHABLE = await isDbReachable();
const MIGRATION_FILE_COUNT = fs
  .readdirSync(path.join(import.meta.dirname, "..", "migrations"))
  .filter((f) => f.endsWith(".sql") && !f.endsWith(".down.sql")).length;

const databaseName = `migrate_lock_${randomUUID().replaceAll("-", "")}`;
const pools: pg.Pool[] = [];

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  if (DB_REACHABLE) await (await getTestPool()).query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
});

test.skipIf(!DB_REACHABLE)(
  "two concurrent boot runs apply each migration file exactly once",
  async () => {
    const admin = await getTestPool();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const url = new URL(process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test");
    url.pathname = `/${databaseName}`;
    // One connection each, like two worker processes booting side by side.
    const [first, second] = [0, 1].map(() => new pg.Pool({ connectionString: url.toString(), max: 1 }));
    if (!first || !second) throw new Error("expected two pools");
    pools.push(first, second);

    const results = await Promise.all([runMigrations(first), runMigrations(second)]);

    expect(results.toSorted((a, b) => a - b)).toEqual([0, MIGRATION_FILE_COUNT]);
    const { rows } = await first.query<{ total: number; distinct_names: number }>(
      "SELECT count(*)::int AS total, count(DISTINCT name)::int AS distinct_names FROM _migrations",
    );
    expect(rows[0]).toEqual({ total: MIGRATION_FILE_COUNT, distinct_names: MIGRATION_FILE_COUNT });
    // The lock is released once the run ends, so a later boot can take it.
    const { rows: held } = await first.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = $1)",
      [databaseName],
    );
    expect(held[0]?.count).toBe(0);
  },
  120_000,
);
