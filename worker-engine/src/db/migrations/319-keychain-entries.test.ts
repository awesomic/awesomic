import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/319-keychain-entries.sql").text();
const down = await Bun.file("src/db/migrations/319-keychain-entries.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("319 keychain entries migration", () => {
  test("creates the table the down migration drops, with no plaintext value column", () => {
    expect(up).toContain("CREATE TABLE IF NOT EXISTS keychain_entries");
    expect(up).toContain("ciphertext    TEXT NOT NULL");
    expect(up).not.toMatch(/\bvalue\s+TEXT/);
    expect(down).toContain("DROP TABLE IF EXISTS keychain_entries");
  });

  /** Runs `fn` against the migration applied inside a throwaway schema with stub parents. */
  async function inScratchSchema(fn: (client: PgClient) => Promise<void>): Promise<void> {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `keychain_318_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up);
      await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  async function insertEntry(client: PgClient, fields: Record<string, unknown>): Promise<void> {
    const row: Record<string, unknown> = {
      id: randomUUID(),
      scope_type: "project",
      scope_id: randomUUID(),
      name: "STRIPE_KEY",
      ciphertext: "v1:x:y",
      sealed: false,
      sealed_host: null,
      sealed_header: null,
      ...fields,
    };
    await client.query(
      `INSERT INTO keychain_entries
         (id, team_id, scope_type, scope_id, name, ciphertext, sealed, sealed_host, sealed_header, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        row.id,
        row.team_id,
        row.scope_type,
        row.scope_id,
        row.name,
        row.ciphertext,
        row.sealed,
        row.sealed_host,
        row.sealed_header,
        row.updated_by ?? null,
      ],
    );
  }

  async function rejects(client: PgClient, fields: Record<string, unknown>): Promise<boolean> {
    await client.query("SAVEPOINT attempt");
    try {
      await insertEntry(client, fields);
      await client.query("RELEASE SAVEPOINT attempt");
      return false;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      return true;
    }
  }

  test.skipIf(!DB_REACHABLE)("sealed shape, scope and name are enforced by the database", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const teamId = team.rows[0]?.id;
      const sealed = { sealed: true, sealed_host: "api.stripe.com", sealed_header: "authorization" };

      expect(await rejects(client, { team_id: teamId, name: "OK_NAME" })).toBe(false);
      expect(await rejects(client, { team_id: teamId, name: "SEALED_OK", ...sealed })).toBe(false);
      expect(await rejects(client, { team_id: teamId, name: "USER_SEALED", scope_type: "user", ...sealed })).toBe(true);
      expect(await rejects(client, { team_id: teamId, name: "NO_HOST", sealed: true, sealed_header: "x" })).toBe(true);
      expect(await rejects(client, { team_id: teamId, name: "HOST_ONLY", sealed_host: "api.stripe.com" })).toBe(true);
      expect(await rejects(client, { team_id: teamId, name: "lower_case" })).toBe(true);
      expect(await rejects(client, { team_id: teamId, name: "BAD", scope_type: "task" })).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("one name per scope; a team deletion removes its entries", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const teamId = team.rows[0]?.id;
      const scopeId = randomUUID();
      await insertEntry(client, { team_id: teamId, scope_id: scopeId });
      expect(await rejects(client, { team_id: teamId, scope_id: scopeId })).toBe(true);
      expect(await rejects(client, { team_id: teamId, scope_id: scopeId, scope_type: "team" })).toBe(false);

      await client.query("DELETE FROM teams WHERE id = $1", [teamId]);
      const left = await client.query("SELECT 1 FROM keychain_entries WHERE team_id = $1", [teamId]);
      expect(left.rowCount).toBe(0);
    });
  });

  test.skipIf(!DB_REACHABLE)("deleting the last editor keeps a shared entry with no editor", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const user = await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id");
      const userId = user.rows[0]?.id;
      await insertEntry(client, { team_id: team.rows[0]?.id, scope_type: "team", updated_by: userId });
      await client.query("DELETE FROM users WHERE id = $1", [userId]);
      const rows = await client.query<{ updated_by: string | null }>("SELECT updated_by FROM keychain_entries");
      expect(rows.rows).toEqual([{ updated_by: null }]);
    });
  });
});
