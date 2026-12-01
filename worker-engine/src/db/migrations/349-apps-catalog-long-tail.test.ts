import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { TRUST_LEVELS, UNAVAILABLE_REASONS } from "@/apps/app-wire.ts";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const base = await Bun.file("src/db/migrations/347-apps-connections.sql").text();
const up = await Bun.file("src/db/migrations/349-apps-catalog-long-tail.sql").text();
const down = await Bun.file("src/db/migrations/349-apps-catalog-long-tail.down.sql").text();
const DB_REACHABLE = await isDbReachable();
const sqlOnly = (text: string) => text.replace(/--.*$/gm, "");

const checkValues = (column: string): string[] =>
  [
    ...(new RegExp(`${column}\\s+TEXT[^\\n]*CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(up)?.[1] ?? "").matchAll(
      /'([^']+)'/g,
    ),
  ].map((m) => m[1] as string);

describe("349 apps catalog long-tail migration", () => {
  test("admits exactly the trust levels and unavailable reasons the worker names", () => {
    expect(checkValues("trust")).toEqual([...TRUST_LEVELS]);
    expect(checkValues("unavailable_reason")).toEqual([...UNAVAILABLE_REASONS]);
  });

  test("leaves auth_config_id and the sign-in kinds alone; the down migration undoes only this", () => {
    expect(sqlOnly(up)).not.toMatch(/auth_config_id|connect_kind|'dcr'/);
    expect(down).toContain("DROP TABLE IF EXISTS app_interest");
    expect(sqlOnly(down)).not.toMatch(/auth_config_id|DROP TABLE IF EXISTS app_catalog/);
  });

  async function inScratchSchema(fn: (client: PgClient) => Promise<void>): Promise<void> {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `apps_325_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(base);
      await client.query(
        `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind, auth_config_id)
         VALUES ('gmail', 'Gmail', 'https://x/gmail', 'oauth', 'ac_kept')`,
      );
      await client.query(up);
      await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  async function rejects(client: PgClient, sql: string, values: unknown[] = []): Promise<boolean> {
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

  test.skipIf(!DB_REACHABLE)(
    "existing rows keep their auth config and read as connectable Beta until synced",
    async () => {
      await inScratchSchema(async (client) => {
        const row = (await client.query("SELECT * FROM app_catalog WHERE toolkit = 'gmail'")).rows[0];
        expect(row).toMatchObject({
          auth_config_id: "ac_kept",
          description: "",
          categories: [],
          tools_count: 0,
          usage_rank: null,
          trust: "beta",
          connectable: true,
          unavailable_reason: null,
          auth_scheme: null,
          synced_at: null,
        });
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("connectable and its reason move together; trust and reasons are checked", async () => {
    await inScratchSchema(async (client) => {
      const set = (sql: string) => rejects(client, `UPDATE app_catalog SET ${sql} WHERE toolkit = 'gmail'`);
      expect(await set("connectable = FALSE")).toBe(true);
      expect(await set("unavailable_reason = 'deprecated'")).toBe(true);
      expect(await set("connectable = FALSE, unavailable_reason = 'deprecated'")).toBe(false);
      expect(await set("connectable = FALSE, unavailable_reason = 'gone_fishing'")).toBe(true);
      expect(await set("trust = 'official'")).toBe(true);
      expect(await set("trust = 'verified'")).toBe(false);
      expect(await set("usage_rank = 0")).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("one Notify me per person and app, gone with the person", async () => {
    await inScratchSchema(async (client) => {
      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      const insert = "INSERT INTO app_interest (toolkit, user_id) VALUES ($1, $2)";
      expect(await rejects(client, insert, ["threads", user])).toBe(false);
      expect(await rejects(client, insert, ["threads", user])).toBe(true);
      expect(await rejects(client, insert, ["Not A Slug", user])).toBe(true);
      await client.query("DELETE FROM users WHERE id = $1", [user]);
      expect((await client.query("SELECT 1 FROM app_interest")).rowCount).toBe(0);
    });
  });

  test.skipIf(!DB_REACHABLE)("the down migration restores the 347 shape and keeps the stored auth config", async () => {
    await inScratchSchema(async (client) => {
      await client.query(down);
      const columns = await client.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'app_catalog' AND table_schema = current_schema() ORDER BY ordinal_position",
      );
      expect(columns.rows.map((r) => r.column_name)).toEqual([
        "toolkit",
        "name",
        "logo_url",
        "connect_kind",
        "auth_config_id",
        "updated_at",
      ]);
      expect((await client.query("SELECT auth_config_id FROM app_catalog")).rows[0]?.auth_config_id).toBe("ac_kept");
    });
  });
});
