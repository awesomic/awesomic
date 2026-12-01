import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/312-user-codex-route.sql").text();
const down = await Bun.file("src/db/migrations/312-user-codex-route.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

describe("312 user Codex route migration", () => {
  test.skipIf(!DB_REACHABLE)("preserves existing users, constrains values, and rolls back cleanly", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
    const client = await pool.connect();
    const schema = `user_codex_route_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY, email TEXT NOT NULL)");
      await client.query("INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'existing@example.test')");
      await client.query(up);
      // A database that applied this change under an earlier filename re-applies it safely.
      await client.query(up);

      const defaulted = await client.query<{ codex_route: string }>("SELECT codex_route FROM users");
      expect(defaulted.rows[0]?.codex_route).toBe("standard");
      await client.query("UPDATE users SET codex_route = 'standard'");
      await client.query("SAVEPOINT invalid_route");
      await expect(client.query("UPDATE users SET codex_route = 'other'")).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT invalid_route");

      await client.query(down);
      await expect(client.query("SELECT codex_route FROM users")).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
      await pool.end();
    }
  });
});
