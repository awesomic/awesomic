import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/290-user-github-connections.sql").text();
const down = await Bun.file("src/db/migrations/290-user-github-connections.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("290 user GitHub connections migration", () => {
  test("keeps one encrypted token per user and drops it with the user", () => {
    expect(up).toContain("user_id         UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE");
    expect(up).toContain("encrypted_token TEXT NOT NULL");
    expect(up).not.toMatch(/\btoken\s+TEXT/);
    expect(down).toContain("DROP TABLE IF EXISTS user_github_connections");
  });

  test.skipIf(!DB_REACHABLE)("deleting the user deletes their connection", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `user_github_290_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(up);
      const user = await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id");
      const userId = user.rows[0]?.id;
      await client.query(
        `INSERT INTO user_github_connections
           (user_id, encrypted_token, token_last4, github_user_id, github_login, commit_name, commit_email)
         VALUES ($1, 'v1:x', 'abcd', 1, 'octocat', 'Octo Cat', '1+octocat@users.noreply.github.com')`,
        [userId],
      );
      await client.query("DELETE FROM users WHERE id = $1", [userId]);
      const left = await client.query("SELECT 1 FROM user_github_connections WHERE user_id = $1", [userId]);
      expect(left.rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
