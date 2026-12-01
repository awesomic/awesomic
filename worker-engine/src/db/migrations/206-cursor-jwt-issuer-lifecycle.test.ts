import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const SQL = await Bun.file("src/db/migrations/206-cursor-jwt-issuer-lifecycle.sql").text();
const DOWN = await Bun.file("src/db/migrations/206-cursor-jwt-issuer-lifecycle.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("migration 206 — Cursor JWT issuer lifecycle", () => {
  test("stores only secret-free sandbox issuer identity and exact turn scope", () => {
    expect(SQL).toContain("issuer_key   TEXT PRIMARY KEY");
    expect(SQL).toContain("issuer_key LIKE 'sandbox:%'");
    expect(SQL).toContain("FOREIGN KEY (turn_id) REFERENCES agent_messages(id) ON DELETE CASCADE");
    expect(SQL).not.toContain("ALTER TABLE agent_messages");
    expect(SQL).not.toContain("UNIQUE (id, session_id)");
    expect(SQL).not.toContain("raw_token");
    expect(SQL).not.toContain("jwt TEXT");
    expect(SQL).toContain("DROP COLUMN IF EXISTS session_id");
    expect(SQL).toContain("ADD CONSTRAINT cursor_jwt_issuers_turn_id_fkey");
  });

  test("persists monotonic closure and bounded expiry", () => {
    expect(SQL).toContain("expires_at  TIMESTAMPTZ NOT NULL");
    expect(SQL).toContain("lease_owner UUID NOT NULL");
    expect(SQL).toContain("lease_expires_at TIMESTAMPTZ NOT NULL");
    expect(SQL).toContain("closed_at   TIMESTAMPTZ");
    expect(SQL).toContain("close_reason TEXT");
    expect(SQL).toContain("cursor_jwt_issuers_active_turn_idx");
    expect(SQL).toContain("cursor_jwt_issuers_active_expiry_idx");
    expect(DOWN).toContain("DROP TABLE IF EXISTS cursor_jwt_issuers");
    expect(DOWN).not.toContain("agent_messages");
  });

  test.skipIf(!DB_REACHABLE)("real DOWN and UP preserve turn ownership without rewriting messages", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(DOWN);
      await client.query(SQL);
      const constraints = await client.query<{ name: string }>(
        `SELECT conname AS name FROM pg_constraint
          WHERE conname = 'cursor_jwt_issuers_turn_id_fkey'
          ORDER BY conname`,
      );
      expect(constraints.rows.map((row) => row.name)).toEqual(["cursor_jwt_issuers_turn_id_fkey"]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  test.skipIf(!DB_REACHABLE)("upgrades the early session-scoped issuer table in place", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(DOWN);
      await client.query(`
        CREATE TABLE cursor_jwt_issuers (
          issuer_key TEXT PRIMARY KEY,
          session_id UUID NOT NULL,
          turn_id UUID NOT NULL,
          sandbox_name TEXT NOT NULL,
          lease_owner UUID NOT NULL,
          lease_expires_at TIMESTAMPTZ NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          closed_at TIMESTAMPTZ,
          close_reason TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await client.query(SQL);

      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'cursor_jwt_issuers'
          ORDER BY column_name`,
      );
      expect(columns.rows.map((row) => row.column_name)).not.toContain("session_id");
      const constraints = await client.query<{ name: string }>(
        `SELECT conname AS name FROM pg_constraint
          WHERE conrelid = 'cursor_jwt_issuers'::regclass
            AND conname = 'cursor_jwt_issuers_turn_id_fkey'`,
      );
      expect(constraints.rows.map((row) => row.name)).toEqual(["cursor_jwt_issuers_turn_id_fkey"]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
