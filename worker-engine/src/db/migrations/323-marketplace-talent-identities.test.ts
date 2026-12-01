import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/323-marketplace-talent-identities.sql").text();
const down = await Bun.file("src/db/migrations/323-marketplace-talent-identities.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `talent_identity_299_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(up);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

async function newUser(client: PgClient): Promise<string> {
  const { rows } = await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id");
  return rows[0]!.id;
}

async function rejects(client: PgClient, sql: string, params: unknown[]): Promise<boolean> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    return false;
  } catch {
    return true;
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
  }
}

const INSERT = `INSERT INTO marketplace_talent_identities (user_id, marketplace_talent_id, linked_via, linked_by)
                VALUES ($1, $2, $3, $4)`;

describe("323 marketplace talent identities migration", () => {
  test("is talent-only, cascades with the user and drops cleanly", () => {
    expect(up).toContain("user_id              UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE");
    expect(up).toContain("marketplace_talent_id BIGINT NOT NULL UNIQUE");
    expect(up).not.toContain("team_id");
    expect(down).toContain("DROP TABLE IF EXISTS marketplace_talent_identities");
    expect(down).toContain("DROP TABLE IF EXISTS marketplace_talent_link_checks");
  });

  test.skipIf(!DB_REACHABLE)("one talent per user and one user per talent", async () => {
    await inScratchSchema(async (client) => {
      const [ana, ben] = [await newUser(client), await newUser(client)];
      await client.query(INSERT, [ana, "4021", "email", null]);
      expect(await rejects(client, INSERT, [ben, "4021", "email", null])).toBe(true);
      expect(await rejects(client, INSERT, [ana, "4022", "email", null])).toBe(true);
      expect(await rejects(client, INSERT, [ben, "4022", "imported", null])).toBe(true);
      expect(await rejects(client, INSERT, [ben, "0", "manual", null])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("deleting the user removes the link and check; deleting the admin keeps it", async () => {
    await inScratchSchema(async (client) => {
      const [talent, admin] = [await newUser(client), await newUser(client)];
      await client.query(INSERT, [talent, "4021", "manual", admin]);
      await client.query("INSERT INTO marketplace_talent_link_checks (user_id) VALUES ($1)", [talent]);

      await client.query("DELETE FROM users WHERE id = $1", [admin]);
      const kept = await client.query("SELECT linked_by FROM marketplace_talent_identities WHERE user_id = $1", [
        talent,
      ]);
      expect(kept.rows).toEqual([{ linked_by: null }]);

      await client.query("DELETE FROM users WHERE id = $1", [talent]);
      const links = await client.query("SELECT 1 FROM marketplace_talent_identities");
      const checks = await client.query("SELECT 1 FROM marketplace_talent_link_checks");
      expect(links.rowCount).toBe(0);
      expect(checks.rowCount).toBe(0);
    });
  });
});
