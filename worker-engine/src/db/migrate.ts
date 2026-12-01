/**
 * Database migration runner.
 * Reads SQL files from src/db/migrations/ and executes them in order.
 * Tracks applied migrations in a _migrations table.
 *
 * Usage: bun run src/db/migrate.ts
 */

import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { loadConfigSafe } from "../shared/config.ts";

const { Pool } = pg;

const MIGRATIONS_DIR = path.join(import.meta.dirname ?? ".", "migrations");
/** The table that records applied migrations; the test fast path reads the same name. */
export const MIGRATIONS_TABLE = "_migrations";

interface MigrationRecord {
  name: string;
  applied_at: Date;
}

type MigrationClient = pg.PoolClient;

/**
 * Session advisory lock held for a whole migration run. Every worker process
 * runs migrations at boot, and several boot together during a release, so the
 * runs queue behind one another and each file is applied exactly once. The
 * other 874_512_xxx keys are the periodic sweeps' locks.
 */
export const MIGRATIONS_ADVISORY_LOCK_KEY = 874_512_100;

async function ensureMigrationsTable(client: MigrationClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      id          SERIAL PRIMARY KEY,
      name        TEXT UNIQUE NOT NULL,
      applied_at  TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

async function getAppliedMigrations(client: MigrationClient): Promise<Set<string>> {
  const result = await client.query<MigrationRecord>(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY id`);
  return new Set(result.rows.map((r) => r.name));
}

async function getMigrationFiles(): Promise<string[]> {
  const entries = fs.readdirSync(MIGRATIONS_DIR);
  // Forward-only: `*.down.sql` files are rollback scripts for manual use
  // (e.g. `psql $DATABASE_URL < migrations/054-foo.down.sql` during
  // incident recovery). There is no `migrate:down` CLI command —
  // rollbacks are human-approved, one-shot, never automated.
  // Without this filter the runner alphabetically picks `052-foo.down.sql`
  // BEFORE `052-foo.sql` and drops tables that the next file would
  // create (caught locally 2026-04-22 — left an empty schema + a bogus
  // `_migrations` row claiming the down was "applied").
  return entries.filter((f) => f.endsWith(".sql") && !f.endsWith(".down.sql")).sort();
}

async function runMigration(client: MigrationClient, filename: string): Promise<void> {
  const filePath = path.join(MIGRATIONS_DIR, filename);
  const sql = fs.readFileSync(filePath, "utf-8");

  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query(`INSERT INTO ${MIGRATIONS_TABLE} (name) VALUES ($1)`, [filename]);
    await client.query("COMMIT");
    console.log(`[migrate] Applied: ${filename}`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/**
 * Run pending migrations using an existing pool.
 * Idempotent — checks _migrations table before applying. The whole run holds
 * MIGRATIONS_ADVISORY_LOCK_KEY on one connection, so a concurrent run waits,
 * then reads the ledger only after the first run finished and applies nothing
 * twice. Everything runs on that one connection, so a pool of max 1 still works.
 */
export async function runMigrations(pool: InstanceType<typeof Pool>): Promise<number> {
  const client = await pool.connect();
  let locked = false;
  let sessionBroken = false;
  try {
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [
      MIGRATIONS_ADVISORY_LOCK_KEY,
    ]);
    if (rows[0]?.locked !== true) {
      // Another booting worker is migrating; a stuck run there shows up as this line.
      console.log("[migrate] Waiting for another process's migration run to finish...");
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATIONS_ADVISORY_LOCK_KEY]);
    }
    locked = true;
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);
    const pending = (await getMigrationFiles()).filter((f) => !applied.has(f));

    for (const file of pending) {
      await runMigration(client, file);
    }

    return pending.length;
  } finally {
    if (locked) {
      // If the unlock fails, destroy the session so the lock dies with it.
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATIONS_ADVISORY_LOCK_KEY]).catch(() => {
        sessionBroken = true;
      });
    }
    client.release(sessionBroken);
  }
}

async function migrate(): Promise<void> {
  const config = loadConfigSafe();
  const databaseUrl = config.databaseUrl ?? "postgresql://worker:worker_dev@localhost:5432/worker_engine";

  console.log("[migrate] Connecting to database...");
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    const applied = await runMigrations(pool);
    if (applied === 0) {
      console.log("[migrate] No pending migrations.");
    } else {
      console.log(`[migrate] ${applied} migration(s) applied successfully.`);
    }
  } catch (err) {
    console.error("[migrate] Migration failed:", err);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

// Run if executed directly (not when imported by main.ts)
if (import.meta.main) {
  migrate();
}
