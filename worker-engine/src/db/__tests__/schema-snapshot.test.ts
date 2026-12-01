/**
 * Schema drift detector.
 *
 * Several worker-engine tests use hand-rolled mock pools that match queries
 * by `text.includes("INSERT INTO design_directions")` and simulate row
 * shapes. Those mocks are fast (60× speedup vs real Postgres) but blind to
 * schema drift — if a column gets renamed or a NOT NULL constraint added,
 * the mocks keep simulating the old shape and tests stay green while
 * production breaks.
 *
 * This test reads `information_schema.columns` for the load-bearing tables
 * referenced by hand-rolled mocks and compares it to a checked-in JSON
 * snapshot. Run with `UPDATE_SCHEMA_SNAPSHOT=1` to regenerate after an
 * intentional schema change; the diff in the next PR is your "did you also
 * update the mocks?" reminder.
 *
 * Tables on the watchlist were chosen by grepping for `INSERT INTO|UPDATE`
 * patterns in *.test.ts files that build mock pools manually:
 * - design_directions  (step-supervisor.test.ts mock)
 * - rag_template_calls (step-supervisor.test.ts mock)
 * - runs               (legacy admin/export/read-model surfaces)
 * - steps              (step-supervisor + full-flow)
 * - run_events         (full-flow)
 * - legacy_agent_sessions     (dead-session-gc)
 * - tasks              (full-flow)
 *
 * Adding a table to MOCK_BACKED_TABLES locks its column list in stone —
 * future ALTERs must update the snapshot in the same PR.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

const MOCK_BACKED_TABLES = [
  "legacy_agent_sessions",
  "design_directions",
  "rag_template_calls",
  "run_events",
  "runs",
  "steps",
  "tasks",
] as const;

interface ColumnShape {
  column_name: string;
  data_type: string;
  is_nullable: "YES" | "NO";
  /** Default expression as Postgres reports it (or null). Helps detect FK/UUID default flips. */
  column_default: string | null;
}

type SchemaSnapshot = Record<string, ColumnShape[]>;

const SNAPSHOT_PATH = join(import.meta.dir, "schema-snapshot.json");

async function readSnapshot(): Promise<SchemaSnapshot | null> {
  try {
    const raw = await readFile(SNAPSHOT_PATH, "utf8");
    return JSON.parse(raw) as SchemaSnapshot;
  } catch {
    return null;
  }
}

async function writeSnapshot(snapshot: SchemaSnapshot): Promise<void> {
  // Stable key order so diffs are reviewable.
  const sorted: SchemaSnapshot = {};
  for (const t of [...Object.keys(snapshot)].sort()) {
    sorted[t] = snapshot[t]!;
  }
  await writeFile(SNAPSHOT_PATH, `${JSON.stringify(sorted, null, 2)}\n`);
}

async function readCurrentSchema(pool: PgPool): Promise<SchemaSnapshot> {
  const { rows } = await pool.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: "YES" | "NO";
    column_default: string | null;
  }>(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])
      ORDER BY table_name, ordinal_position`,
    [MOCK_BACKED_TABLES as unknown as string[]],
  );

  const schema: SchemaSnapshot = {};
  for (const row of rows) {
    if (!schema[row.table_name]) schema[row.table_name] = [];
    schema[row.table_name]?.push({
      column_name: row.column_name,
      data_type: row.data_type,
      is_nullable: row.is_nullable,
      column_default: row.column_default,
    });
  }
  return schema;
}

const DB_AVAILABLE = await isDbReachable();
const UPDATE_MODE = process.env.UPDATE_SCHEMA_SNAPSHOT === "1";

describe.skipIf(!DB_AVAILABLE)("schema-snapshot — mock-backed tables must not drift", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (UPDATE_MODE) await teardownPool();
  });

  test("every watched table is present in the live schema", async () => {
    const live = await readCurrentSchema(pool);
    const missing = MOCK_BACKED_TABLES.filter((t) => !live[t] || live[t]?.length === 0);
    expect(missing).toEqual([]);
  });

  test("live schema matches the checked-in snapshot (run with UPDATE_SCHEMA_SNAPSHOT=1 to refresh)", async () => {
    const live = await readCurrentSchema(pool);

    if (UPDATE_MODE) {
      await writeSnapshot(live);
      console.log(`[schema-snapshot] Wrote ${SNAPSHOT_PATH}`);
      // Soft-pass when refreshing — the diff is the artifact, not the test.
      expect(true).toBe(true);
      return;
    }

    const snapshot = await readSnapshot();
    if (snapshot === null) {
      throw new Error(
        `Schema snapshot missing at ${SNAPSHOT_PATH}. Run \`UPDATE_SCHEMA_SNAPSHOT=1 bun test src/db/__tests__/schema-snapshot.test.ts\` to seed it, then commit the file.`,
      );
    }

    // Per-table comparison so failures point at the offending table.
    for (const table of MOCK_BACKED_TABLES) {
      const liveCols = live[table] ?? [];
      const snapCols = snapshot[table] ?? [];
      expect(
        liveCols,
        `${table} schema drifted from snapshot — review the diff and update legacy read-model mocks before refreshing the snapshot.`,
      ).toEqual(snapCols);
    }
  });
});
