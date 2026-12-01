import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/248-sandbox-llm-usage.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/248-sandbox-llm-usage.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("248-sandbox-llm-usage migration", () => {
  test("creates the sbx_ billing floor keyed by attempt_id with no runtime FK", () => {
    expect(MIGRATION_SQL).toContain("CREATE TABLE IF NOT EXISTS sandbox_llm_usage");
    // Idempotency key: one attempt bills once even if observed twice.
    expect(MIGRATION_SQL).toContain("attempt_id                   TEXT NOT NULL");
    expect(MIGRATION_SQL).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_sandbox_llm_usage_attempt");
    expect(MIGRATION_SQL).toContain("idx_sandbox_llm_usage_token");
    // Partial index for the unreconciled sweep, grouped per (session, turn).
    expect(MIGRATION_SQL).toMatch(/idx_sandbox_llm_usage_unreconciled[\s\S]*WHERE reconciled_at IS NULL/);
    // sbx_ tokens are stateless-signed, not DB rows: the table carries NO FK.
    expect(MIGRATION_SQL).not.toMatch(/REFERENCES/i);
    expect(MIGRATION_DOWN_SQL).toContain("DROP TABLE IF EXISTS sandbox_llm_usage");
  });

  test.skipIf(!DB_REACHABLE)("applies up, upserts one attempt once, and rolls back", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `sbx_usage_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(MIGRATION_SQL);

      const { rows: columnRows } = await client.query<{
        column_name: string;
        data_type: string;
        is_nullable: "YES" | "NO";
      }>(
        `SELECT column_name, data_type, is_nullable
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'sandbox_llm_usage'`,
        [schema],
      );
      const columns = new Map(columnRows.map((r) => [r.column_name, r]));
      expect(columns.get("attempt_id")).toMatchObject({ data_type: "text", is_nullable: "NO" });
      expect(columns.get("session_id")).toMatchObject({ data_type: "uuid", is_nullable: "YES" });
      expect(columns.get("cost_usd")).toMatchObject({ data_type: "numeric", is_nullable: "NO" });
      expect(columns.get("provider_cost_usd")).toMatchObject({ data_type: "numeric", is_nullable: "YES" });
      expect(columns.get("reconciled_at")).toMatchObject({
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      });

      const attemptId = `attempt_${randomUUID()}`;
      const insert = async (outputTokens: number) =>
        client.query(
          `INSERT INTO sandbox_llm_usage (attempt_id, token_identity, sandbox_name, provider, model, output_tokens)
             VALUES ($1, 'tokhash', 'sbx-1', 'anthropic', 'claude', $2)
           ON CONFLICT (attempt_id) DO UPDATE SET output_tokens = EXCLUDED.output_tokens`,
          [attemptId, outputTokens],
        );
      await insert(10);
      // Double-observation of the same attempt normalizes to the final cumulative
      // counter — one row, last-writer-wins — not a second bill.
      await insert(42);
      const rows = await client.query<{ n: string; total: string }>(
        `SELECT COUNT(*)::text AS n, MAX(output_tokens)::text AS total FROM sandbox_llm_usage WHERE attempt_id = $1`,
        [attemptId],
      );
      expect(rows.rows[0]).toEqual({ n: "1", total: "42" });

      await client.query(MIGRATION_DOWN_SQL);
      const afterDown = await client.query<{ present: boolean }>(
        `SELECT to_regclass('${schema}.sandbox_llm_usage') IS NOT NULL AS present`,
      );
      expect(afterDown.rows[0]?.present).toBe(false);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
