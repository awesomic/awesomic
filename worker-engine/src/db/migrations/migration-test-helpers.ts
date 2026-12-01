/**
 * Shared helpers for migration tests.
 *
 * Several migration tests run the same `information_schema` introspection
 * queries and the same `pipeline_configs.phases` JSONB unwrap. Centralising
 * them means a Postgres version bump or a JSONB-type-coercion change
 * (Bun.sql vs pg behaviour drift, AGENTS.md § Conditional gotchas) is one edit, not 13.
 */

import type { PgPool } from "../../__tests__/setup.ts";

/** A single phase definition as stored in `pipeline_configs.phases` JSONB. */
export interface PhaseDef {
  phase: string;
  role: string;
  dependsOn: string[];
}

/** Column metadata as exposed by `information_schema.columns`. */
export interface ColumnInfo {
  data_type: string;
  is_nullable: "YES" | "NO";
}

/**
 * Load the `phases` JSONB array for a pipeline config slug. Handles both pg
 * (returns parsed object) and Bun.sql-shaped drivers (sometimes returns
 * stringified JSON) — see AGENTS.md § Conditional gotchas.
 */
export async function loadPipelinePhases(pool: PgPool, slug: string): Promise<PhaseDef[]> {
  const { rows } = await pool.query<{ phases: PhaseDef[] | string }>(
    `SELECT phases FROM pipeline_configs WHERE slug = $1`,
    [slug],
  );
  const raw = rows[0]?.phases;
  if (raw === undefined) {
    throw new Error(`pipeline_configs.phases missing for slug=${slug}`);
  }
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as PhaseDef[];
}

/** Assert all expected tables exist in `public` schema. */
export async function assertTablesExist(pool: PgPool, expected: string[]): Promise<string[]> {
  const { rows } = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])`,
    [expected],
  );
  return rows.map((r) => r.table_name).sort();
}

/**
 * Read column metadata for a table. Returns a Map keyed by column_name so
 * callers can assert per-column without dealing with array order.
 */
export async function getColumnsByName(pool: PgPool, table: string): Promise<Map<string, ColumnInfo>> {
  const { rows } = await pool.query<{
    column_name: string;
    data_type: string;
    is_nullable: "YES" | "NO";
  }>(
    `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  const out = new Map<string, ColumnInfo>();
  for (const r of rows) out.set(r.column_name, { data_type: r.data_type, is_nullable: r.is_nullable });
  return out;
}
