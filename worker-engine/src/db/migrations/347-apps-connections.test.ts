import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { CONNECT_KINDS, CONNECTION_STATUSES } from "@/apps/app-wire.ts";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/347-apps-connections.sql").text();
const down = await Bun.file("src/db/migrations/347-apps-connections.down.sql").text();
const DB_REACHABLE = await isDbReachable();

const checkValues = (column: string): string[] =>
  [
    ...(new RegExp(`${column}\\s+TEXT NOT NULL CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(up)?.[1] ?? "").matchAll(
      /'([^']+)'/g,
    ),
  ].map((m) => m[1] as string);

describe("347 apps connections migration", () => {
  test("admits exactly the statuses and sign-in kinds the worker names", () => {
    expect(checkValues("status")).toEqual([...CONNECTION_STATUSES]);
    expect(checkValues("connect_kind")).toEqual([...CONNECT_KINDS]);
  });

  test("creates only this lane's tables, and the down migration drops both", () => {
    expect(up).not.toMatch(/user_app_sessions|chat_app_access/);
    expect(down).toContain("DROP TABLE IF EXISTS user_app_connections");
    expect(down).toContain("DROP TABLE IF EXISTS app_catalog");
    expect(down.indexOf("user_app_connections")).toBeLessThan(down.indexOf("DROP TABLE IF EXISTS app_catalog"));
  });

  async function inScratchSchema(fn: (client: PgClient) => Promise<void>): Promise<void> {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `apps_322_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up);
      await client.query(
        "INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind) VALUES ('gmail', 'Gmail', 'https://x/gmail', 'oauth')",
      );
      await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  async function rejects(client: PgClient, sql: string, values: unknown[]): Promise<boolean> {
    await client.query("SAVEPOINT attempt");
    try {
      await client.query(sql, values);
      await client.query("RELEASE SAVEPOINT attempt");
      return false;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      return true;
    }
  }

  const INSERT = `INSERT INTO user_app_connections (user_id, toolkit, status, external_account_id, queue_id, expires_at)
                  VALUES ($1, 'gmail', $2, $3, $4, $5)`;

  test.skipIf(!DB_REACHABLE)("one live connection per person and app; pending rows need a fresh queue", async () => {
    await inScratchSchema(async (client) => {
      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      const soon = new Date(Date.now() + 60_000);
      expect(await rejects(client, INSERT, [user, "active", "ca_1", null, null])).toBe(false);
      expect(await rejects(client, INSERT, [user, "active", "ca_2", null, null])).toBe(true);
      expect(await rejects(client, INSERT, [user, "expired", "ca_2", null, null])).toBe(true);
      expect(await rejects(client, INSERT, [user, "revoked", "ca_2", null, null])).toBe(false);
      expect(await rejects(client, INSERT, [user, "pending", null, randomUUID(), soon])).toBe(false);
      expect(await rejects(client, INSERT, [user, "pending", null, randomUUID(), soon])).toBe(false);
      expect(await rejects(client, INSERT, [user, "pending", null, null, soon])).toBe(true);
      expect(await rejects(client, INSERT, [user, "pending", "ca_3", randomUUID(), soon])).toBe(true);
      expect(await rejects(client, INSERT, [user, "connected", null, null, null])).toBe(true);
      // A Composio account belongs to one row.
      expect(await rejects(client, INSERT, [user, "failed", "ca_1", null, null])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("deleting the user deletes their connections", async () => {
    await inScratchSchema(async (client) => {
      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      await client.query(INSERT, [user, "active", "ca_1", null, null]);
      await client.query("DELETE FROM users WHERE id = $1", [user]);
      expect((await client.query("SELECT 1 FROM user_app_connections")).rowCount).toBe(0);
    });
  });

  test.skipIf(!DB_REACHABLE)("toolkit slugs and sign-in kinds are checked by the database", async () => {
    await inScratchSchema(async (client) => {
      const insert = "INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind) VALUES ($1, 'X', 'u', $2)";
      expect(await rejects(client, insert, ["slack", "oauth"])).toBe(false);
      expect(await rejects(client, insert, ["Bad Slug", "oauth"])).toBe(true);
      expect(await rejects(client, insert, ["dcr_app", "dcr"])).toBe(true);
    });
  });
});
