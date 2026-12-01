import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import type { PgClient } from "../../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";

// Found by slug, not number: the number is picked at push time (open PRs hold the next ones).
const dir = "src/db/migrations";
const file = (suffix: string): string => {
  const name = readdirSync(dir).find((entry) => new RegExp(`^\\d{3}-admin-user-activity-cache${suffix}$`).test(entry));
  if (!name) throw new Error(`admin-user-activity-cache${suffix} not found in ${dir}`);
  return `${dir}/${name}`;
};
const UP = await Bun.file(file("\\.sql")).text();
const DOWN = await Bun.file(file("\\.down\\.sql")).text();
const DB_REACHABLE = await isDbReachable();

/** The migration's parent in a private schema, rolled back afterwards: nothing touches the shared tables. */
async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `admin_activity_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(UP);
    await client.query(UP); // replay-safe
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

describe.skipIf(!DB_REACHABLE)("migration admin-user-activity-cache", () => {
  test("one row per person, both instants required, gone with the person; the rollback drops it", async () => {
    await inScratchSchema(async (client) => {
      const { rows: columns } = await client.query<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'admin_user_activity' ORDER BY ordinal_position`,
      );
      expect(columns).toEqual([
        { column_name: "user_id", data_type: "uuid", is_nullable: "NO" },
        { column_name: "first_active_at", data_type: "timestamp with time zone", is_nullable: "NO" },
        { column_name: "last_active_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      ]);

      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      const insert = () =>
        client.query("INSERT INTO admin_user_activity VALUES ($1, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z')", [
          user,
        ]);
      await insert();
      await client.query("SAVEPOINT duplicate");
      await expect(insert()).rejects.toThrow(/admin_user_activity_pkey/);
      await client.query("ROLLBACK TO SAVEPOINT duplicate");
      await client.query("SAVEPOINT stranger");
      await expect(
        client.query("INSERT INTO admin_user_activity VALUES ($1, now(), now())", [randomUUID()]),
      ).rejects.toThrow(/admin_user_activity_user_id_fkey/);
      await client.query("ROLLBACK TO SAVEPOINT stranger");

      await client.query("DELETE FROM users WHERE id = $1", [user]);
      expect((await client.query("SELECT 1 FROM admin_user_activity")).rowCount).toBe(0);

      await client.query(DOWN);
      expect((await client.query("SELECT to_regclass('admin_user_activity') AS t")).rows[0]?.t).toBeNull();
    });
  });
});
