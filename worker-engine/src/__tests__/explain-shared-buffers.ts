import type { PgPool } from "@/__tests__/setup.ts";

interface ExplainDocument {
  Plan: Record<string, unknown>;
}

/** Runs EXPLAIN (ANALYZE, BUFFERS) and returns the statement's shared hit + read blocks. */
export async function explainSharedBuffers(pool: PgPool, sql: string, params: unknown[]): Promise<number> {
  const result = await pool.query<{ "QUERY PLAN": ExplainDocument[] }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
    params,
  );
  const plan = result.rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) throw new Error("EXPLAIN did not return a root plan");
  return Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
}
