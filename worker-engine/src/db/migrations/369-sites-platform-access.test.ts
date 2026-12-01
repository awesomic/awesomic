import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SITE_PLATFORM_ACCESS_VALUES } from "@/api/routes/site-platform-access.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/369-sites-platform-access.sql").text();
const DOWN = await Bun.file("src/db/migrations/369-sites-platform-access.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("369 sites.platform_access migration", () => {
  test("the database enum matches the values written by the application", () => {
    const members = UP.match(/platform_access IN \(([^)]*)\)/)?.[1] ?? "";
    expect([...(members.match(/'[a-z_]+'/g) ?? [])]).toEqual(SITE_PLATFORM_ACCESS_VALUES.map((value) => `'${value}'`));
    expect(UP).toContain("platform_access TEXT NOT NULL DEFAULT 'project'");
    expect(DOWN).toContain("DROP COLUMN IF EXISTS platform_access");
  });

  test.skipIf(!DB_REACHABLE)(
    "defaults existing and new sites to project access and rejects unknown values",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `sites_platform_access_369_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        const table = `"${schema}".migration_sites`;
        await client.query(`CREATE TABLE ${table} (id UUID PRIMARY KEY DEFAULT gen_random_uuid())`);
        await client.query(`INSERT INTO ${table} DEFAULT VALUES`);
        const scopedUp = UP.replace("ALTER TABLE sites", `ALTER TABLE ${table}`);
        const scopedDown = DOWN.replace("ALTER TABLE sites", `ALTER TABLE ${table}`);
        await client.query(scopedUp);
        await client.query(`INSERT INTO ${table} DEFAULT VALUES`);
        await client.query(`INSERT INTO ${table} (platform_access) VALUES ('public')`);
        await client.query("SAVEPOINT unknown_platform_access");
        await expect(client.query(`INSERT INTO ${table} (platform_access) VALUES ('private')`)).rejects.toThrow();
        await client.query("ROLLBACK TO SAVEPOINT unknown_platform_access");
        const rows = await client.query<{ platform_access: string }>(
          `SELECT platform_access FROM ${table} ORDER BY platform_access`,
        );
        expect(rows.rows.map((row) => row.platform_access)).toEqual(["project", "project", "public"]);
        await client.query(scopedDown);
        const column = await client.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'migration_sites' AND column_name = 'platform_access'`,
          [schema],
        );
        expect(column.rows).toHaveLength(0);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
