import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/328-connect-trust-root.sql").text();
const DOWN = await Bun.file("src/db/migrations/328-connect-trust-root.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("328 connect trust root migration against PostgreSQL", () => {
  test.skipIf(!DB_REACHABLE)("runs up/down and cascades without any plaintext credential column", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `connect_317_${randomUUID().replaceAll("-", "")}`;
    const userId = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
      await client.query(UP);
      const columns = await client.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name LIKE 'connect_%'
          ORDER BY table_name, ordinal_position`,
        [schema],
      );
      expect(new Set(columns.rows.map(({ table_name }) => table_name))).toEqual(
        new Set(["connect_oauth_clients", "connect_grants", "connect_tokens"]),
      );
      expect(columns.rows.map(({ column_name }) => column_name)).not.toContain("token");
      expect(columns.rows.map(({ column_name }) => column_name)).not.toContain("plaintext");
      const indexes = await client.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE 'connect_%'",
        [schema],
      );
      expect(indexes.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            indexname: "connect_grants_client_id_idx",
            indexdef: expect.stringContaining("WHERE (client_id IS NOT NULL)"),
          }),
          expect.objectContaining({
            indexname: "connect_tokens_successor_id_idx",
            indexdef: expect.stringContaining("WHERE (successor_id IS NOT NULL)"),
          }),
        ]),
      );

      await client.query("INSERT INTO users (id) VALUES ($1)", [userId]);
      const clientId = `dcr_${randomUUID()}`;
      await client.query("INSERT INTO connect_oauth_clients (client_id, client_name) VALUES ($1, 'Cascade client')", [
        clientId,
      ]);
      const grant = await client.query<{ id: string }>(
        `INSERT INTO connect_grants (user_id, kind, client_id, label, scopes, resource)
         VALUES ($1, 'oauth', $2, 'Test', ARRAY['read'], 'https://studio.example/mcp') RETURNING id`,
        [userId, clientId],
      );
      await client.query(
        `INSERT INTO connect_tokens (grant_id, kind, token_hash, last4)
         VALUES ($1, 'key', $2, 'Ab_9')`,
        [grant.rows[0]?.id, "a".repeat(64)],
      );
      await client.query("DELETE FROM connect_oauth_clients WHERE client_id = $1", [clientId]);
      expect((await client.query("SELECT 1 FROM connect_grants")).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM connect_tokens")).rowCount).toBe(0);

      const personalGrant = await client.query<{ id: string }>(
        `INSERT INTO connect_grants (user_id, kind, label, scopes, resource)
         VALUES ($1, 'personal_key', 'Test', ARRAY['read'], 'https://studio.example/mcp') RETURNING id`,
        [userId],
      );
      await client.query(
        `INSERT INTO connect_tokens (grant_id, kind, token_hash, last4)
         VALUES ($1, 'key', $2, 'Ab_9')`,
        [personalGrant.rows[0]?.id, "b".repeat(64)],
      );
      await client.query("DELETE FROM users WHERE id = $1", [userId]);
      expect((await client.query("SELECT 1 FROM connect_grants")).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM connect_tokens")).rowCount).toBe(0);

      await client.query(DOWN);
      const tables = await client.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'connect_%'",
        [schema],
      );
      expect(tables.rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
