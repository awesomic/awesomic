/**
 * Build a Postgres template database for parallel test shards.
 *
 * Idea: run migrations once against `worker_engine_test_template`, mark it
 * IS_TEMPLATE, then `CREATE DATABASE test_shard_N TEMPLATE worker_engine_test_template`
 * gives each shard a fresh isolated DB in ~50-200ms (Postgres copies files).
 *
 * Usage:
 *   bun run scripts/setup-test-template-db.ts
 *   ADMIN_DATABASE_URL=postgresql://worker:worker_dev@localhost:5436/postgres \
 *   TEMPLATE_DB_NAME=worker_engine_test_template \
 *   bun run scripts/setup-test-template-db.ts
 */

import pg from "pg";
import { runMigrations } from "../src/db/migrate.ts";

const { Pool } = pg;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? "postgresql://worker:worker_dev@localhost:5436/postgres";
const TEMPLATE_NAME = process.env.TEMPLATE_DB_NAME ?? "worker_engine_test_template";

function urlForDb(adminUrl: string, dbName: string): string {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function dropAndCreateTemplate(): Promise<void> {
  const admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
  try {
    // Allow drop even if it's marked IS_TEMPLATE (must un-mark first).
    await admin.query(`UPDATE pg_database SET datistemplate = false WHERE datname = $1`, [TEMPLATE_NAME]);
    // Kick any open connections.
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [TEMPLATE_NAME],
    );
    await admin.query(`DROP DATABASE IF EXISTS "${TEMPLATE_NAME}"`);
    await admin.query(`CREATE DATABASE "${TEMPLATE_NAME}"`);
    console.log(`[template] Created ${TEMPLATE_NAME}`);
  } finally {
    await admin.end();
  }
}

async function migrateTemplate(): Promise<void> {
  const pool = new Pool({ connectionString: urlForDb(ADMIN_URL, TEMPLATE_NAME), max: 2 });
  try {
    const n = await runMigrations(pool);
    console.log(`[template] Applied ${n} migration(s)`);
  } finally {
    await pool.end();
  }
}

async function markAsTemplate(): Promise<void> {
  const admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
  try {
    // Block writes + allow use as TEMPLATE source.
    await admin.query(`UPDATE pg_database SET datistemplate = true WHERE datname = $1`, [TEMPLATE_NAME]);
    console.log(`[template] Marked ${TEMPLATE_NAME} as template`);
  } finally {
    await admin.end();
  }
}

async function main(): Promise<void> {
  await dropAndCreateTemplate();
  await migrateTemplate();
  await markAsTemplate();
}

main().catch((err) => {
  console.error("[template] Setup failed:", err);
  process.exit(1);
});
