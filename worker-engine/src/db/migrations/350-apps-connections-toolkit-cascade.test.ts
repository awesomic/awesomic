import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const base = await Bun.file("src/db/migrations/347-apps-connections.sql").text();
const up = await Bun.file("src/db/migrations/350-apps-connections-toolkit-cascade.sql").text();
const down = await Bun.file("src/db/migrations/350-apps-connections-toolkit-cascade.down.sql").text();
const DB_REACHABLE = await isDbReachable();
const sqlOnly = (text: string) => text.replace(/--.*$/gm, "");

describe("350 apps connections toolkit cascade migration", () => {
  test("replaces only the toolkit key; the down migration restores 347's NO ACTION key", () => {
    expect(sqlOnly(up)).toContain("REFERENCES app_catalog(toolkit) ON DELETE CASCADE");
    expect(sqlOnly(up)).not.toMatch(/CREATE TABLE|DROP TABLE|DROP COLUMN/);
    expect(sqlOnly(down)).toContain("REFERENCES app_catalog(toolkit) NOT VALID");
    expect(sqlOnly(down)).not.toContain("ON DELETE");
  });

  async function inScratchSchema(fn: (client: PgClient) => Promise<void>): Promise<void> {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `apps_350_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(base);
      await client.query(
        "INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind) VALUES ('gmail', 'Gmail', 'https://x/gmail', 'oauth')",
      );
      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      await client.query(
        "INSERT INTO user_app_connections (user_id, toolkit, status, external_account_id) VALUES ($1, 'gmail', 'active', 'ca_1')",
        [user],
      );
      await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  async function deleteCatalogRow(client: PgClient): Promise<"deleted" | "refused"> {
    await client.query("SAVEPOINT attempt");
    try {
      await client.query("DELETE FROM app_catalog WHERE toolkit = 'gmail'");
      await client.query("RELEASE SAVEPOINT attempt");
      return "deleted";
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      return "refused";
    }
  }

  test.skipIf(!DB_REACHABLE)("a catalog row's connections go with it; rolling back refuses that again", async () => {
    await inScratchSchema(async (client) => {
      // 347 alone: the delete is refused.
      expect(await deleteCatalogRow(client)).toBe("refused");
      await client.query(down);
      expect(await deleteCatalogRow(client)).toBe("refused");
      await client.query(up);
      // Re-applying is harmless.
      await client.query(up);
      expect(await deleteCatalogRow(client)).toBe("deleted");
      expect((await client.query("SELECT 1 FROM user_app_connections")).rowCount).toBe(0);
    });
  });

  test.skipIf(!DB_REACHABLE)("the migrated database's toolkit key cascades", async () => {
    const pool = await getTestPool();
    const result = await pool.query<{ confdeltype: string }>(
      `SELECT confdeltype FROM pg_constraint
        WHERE conname = 'user_app_connections_toolkit_fkey'
          AND conrelid = 'public.user_app_connections'::regclass`,
    );
    expect(result.rows.map((row) => row.confdeltype)).toEqual(["c"]);
  });
});
