import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/305-mcp-user-scope-bindings.sql").text();
const DOWN = await Bun.file("src/db/migrations/305-mcp-user-scope-bindings.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("303 personal MCP binding scope migration", () => {
  test("admits the user scope member without dropping the existing five", () => {
    expect(UP).toContain("DROP CONSTRAINT IF EXISTS mcp_bindings_scope_type_check");
    expect(UP).toContain("CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent', 'user'))");
  });

  test("cleans personal bindings up when their owning user row is deleted", () => {
    expect(UP).toContain("ELSIF TG_TABLE_NAME = 'users' THEN");
    expect(UP).toContain("DELETE FROM mcp_bindings WHERE scope_type = 'user' AND scope_id = OLD.id");
    expect(UP).toContain("CREATE TRIGGER trg_mcp_bindings_cleanup_users");
    expect(UP).toContain("AFTER DELETE ON users");
  });

  test("rollback removes personal rows, the users trigger, and the sixth member", () => {
    expect(DOWN).toContain("DELETE FROM mcp_bindings WHERE scope_type = 'user'");
    expect(DOWN).toContain("DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_users ON users");
    expect(DOWN).not.toContain("TG_TABLE_NAME = 'users'");
    expect(DOWN).toContain("CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent'))");
    expect(DOWN.indexOf("DELETE FROM mcp_bindings WHERE scope_type = 'user'")).toBeLessThan(
      DOWN.indexOf("ADD CONSTRAINT mcp_bindings_scope_type_check"),
    );
  });

  test.skipIf(!DB_REACHABLE)("enforces the widened check and cascades personal bindings on user delete", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `mcp_user_scope_303_${randomUUID().replaceAll("-", "")}`;
    const userId = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE users (id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE mcp_bindings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        scope_type TEXT NOT NULL
          CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent')),
        scope_id UUID
      )`);
      await client.query(`INSERT INTO users (id) VALUES ($1)`, [userId]);

      await client.query("SAVEPOINT before_up");
      await expect(
        client.query(`INSERT INTO mcp_bindings (scope_type, scope_id) VALUES ('user', $1)`, [userId]),
      ).rejects.toThrow(/scope_type/);
      await client.query("ROLLBACK TO SAVEPOINT before_up");

      await client.query(UP);
      await client.query(`INSERT INTO mcp_bindings (scope_type, scope_id) VALUES ('user', $1)`, [userId]);
      await client.query(`INSERT INTO mcp_bindings (scope_type, scope_id) VALUES ('team', NULL)`);
      await client.query("SAVEPOINT unknown_member");
      await expect(
        client.query(`INSERT INTO mcp_bindings (scope_type, scope_id) VALUES ('org', $1)`, [userId]),
      ).rejects.toThrow(/scope_type/);
      await client.query("ROLLBACK TO SAVEPOINT unknown_member");

      // Deleting the user must take only that user's personal bindings.
      await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
      const remaining = await client.query<{ scope_type: string }>(`SELECT scope_type FROM mcp_bindings`);
      expect(remaining.rows).toEqual([{ scope_type: "team" }]);

      await client.query(`INSERT INTO users (id) VALUES ($1)`, [userId]);
      await client.query(`INSERT INTO mcp_bindings (scope_type, scope_id) VALUES ('user', $1)`, [userId]);
      await client.query(DOWN);
      const afterDown = await client.query<{ scope_type: string }>(`SELECT scope_type FROM mcp_bindings`);
      expect(afterDown.rows).toEqual([{ scope_type: "team" }]);
      const triggers = await client.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = 'users' AND NOT t.tgisinternal`,
        [schema],
      );
      expect(triggers.rows).toEqual([]);
      await client.query("SAVEPOINT after_down");
      await expect(
        client.query(`INSERT INTO mcp_bindings (scope_type, scope_id) VALUES ('user', $1)`, [userId]),
      ).rejects.toThrow(/scope_type/);
      await client.query("ROLLBACK TO SAVEPOINT after_down");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
