import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const SQL = await Bun.file("src/db/migrations/263-memory-refresh-cursor-authority.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("migration 263 - Memory refresh Cursor authority", () => {
  test("stores exactly one closed owner kind and a durable replay fence", () => {
    expect(SQL).toContain("owner_kind = 'agent_turn'");
    expect(SQL).toContain("owner_kind = 'memory_refresh'");
    expect(SQL).toContain("cursor_jwt_issuers_exact_owner_check");
    expect(SQL).toContain("refresh_run_id UUID REFERENCES personal_memory_refresh_runs(id) ON DELETE CASCADE");
    expect(SQL).toContain("provider_admitted_at TIMESTAMPTZ");
    expect(SQL).not.toContain("agent_sessions");
    expect(SQL).not.toContain("agent_messages (");
  });

  test.skipIf(!DB_REACHABLE)("applies with an exactly-one-owner constraint on the current schema", async () => {
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
      max: 1,
    });
    const client = await pool.connect();
    const schema = `memory_refresh_authority_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE agent_messages(id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE personal_memory_refresh_runs(id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE cursor_jwt_issuers(
        id UUID PRIMARY KEY,
        turn_id UUID NOT NULL REFERENCES agent_messages(id),
        closed_at TIMESTAMPTZ
      )`);
      await client.query(SQL);
      const constraints = await client.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
          WHERE conrelid = 'cursor_jwt_issuers'::regclass
            AND conname = 'cursor_jwt_issuers_exact_owner_check'`,
      );
      expect(constraints.rows[0]?.definition).toContain("memory_refresh");
      expect(constraints.rows[0]?.definition).toContain("agent_turn");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});
