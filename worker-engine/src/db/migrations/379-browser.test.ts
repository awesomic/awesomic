import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/379-browser.sql").text();
const DOWN = await Bun.file("src/db/migrations/379-browser.down.sql").text();
const DB_REACHABLE = await isDbReachable();
const TABLES = ["browser_profiles", "browser_history", "browser_logins"] as const;

/** Runs `fn` against the migration applied inside a throwaway schema with stub parents. */
async function inScratchSchema(fn: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `browser_379_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(UP);
    await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

async function newId(client: PgClient, table: "users" | "projects"): Promise<string> {
  const row = await client.query<{ id: string }>(`INSERT INTO ${table} DEFAULT VALUES RETURNING id`);
  return row.rows[0]?.id ?? "";
}

async function rejects(client: PgClient, sql: string, params: unknown[]): Promise<boolean> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT attempt");
    return false;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return true;
  }
}

const INSERT_LOGIN = `INSERT INTO browser_logins (id, scope_type, scope_id, owner_user_id, site, cookie_count, value_ciphertext)
  VALUES ($1, $2, $3, $4, $5, $6, '\\x01'::bytea)`;

describe("379 browser migration", () => {
  test("creates the three tables the down migration drops, with no plaintext session or cookie column", () => {
    for (const table of TABLES) {
      expect(UP).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      expect(DOWN).toContain(`DROP TABLE IF EXISTS ${table}`);
    }
    expect(UP).toContain("state_ciphertext BYTEA");
    expect(UP).toContain("value_ciphertext BYTEA NOT NULL");
    expect(UP).not.toMatch(/\b(cookies|value|state)\s+(TEXT|JSONB|BYTEA)/i);
  });

  test("a project shares one login per site, and the down migration drops that index", () => {
    expect(UP).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS browser_logins_project_site_key ON browser_logins \(scope_id, site\)\s+WHERE scope_type = 'project'/,
    );
    expect(DOWN).toContain("DROP INDEX IF EXISTS browser_logins_project_site_key");
  });

  test.skipIf(!DB_REACHABLE)("up then down leaves no browser table behind", async () => {
    await inScratchSchema(async (client) => {
      const present = await client.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name",
      );
      expect(present.rows.map((row) => row.table_name)).toEqual([...TABLES, "projects", "users"].sort());
      await client.query(DOWN);
      const after = await client.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name",
      );
      expect(after.rows.map((row) => row.table_name)).toEqual(["projects", "users"]);
      const index = await client.query(
        "SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'browser_logins_project_site_key'",
      );
      expect(index.rowCount).toBe(0);
      // Re-applying is idempotent after a rollback.
      await client.query(UP);
      await client.query(UP);
    });
  });

  test.skipIf(!DB_REACHABLE)("login scope, site shape and owner are enforced by the database", async () => {
    await inScratchSchema(async (client) => {
      const owner = await newId(client, "users");
      const project = await newId(client, "projects");
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", owner, owner, "github.com", 3])).toBe(false);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "project", project, owner, "github.com", 3])).toBe(
        false,
      );
      // Same owner, scope and site twice.
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", owner, owner, "github.com", 1])).toBe(true);
      // A user-scope row always names its owner.
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", project, owner, "example.com", 1])).toBe(true);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "team", project, owner, "example.com", 1])).toBe(true);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", owner, owner, "Example.com", 1])).toBe(true);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", owner, owner, ".example.com", 1])).toBe(true);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", owner, owner, "example.org", 0])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("only one member's login per site can be shared with a project", async () => {
    await inScratchSchema(async (client) => {
      const index = await client.query(
        "SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'browser_logins_project_site_key'",
      );
      expect(index.rowCount).toBe(1);
      const ann = await newId(client, "users");
      const bob = await newId(client, "users");
      const project = await newId(client, "projects");
      const other = await newId(client, "projects");
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "project", project, ann, "github.com", 1])).toBe(false);
      // Another member's share of the same site in the same project.
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "project", project, bob, "github.com", 1])).toBe(true);
      // The same site in another project, another site, and private logins are all fine.
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "project", other, bob, "github.com", 1])).toBe(false);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "project", project, bob, "gitlab.com", 1])).toBe(false);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", ann, ann, "github.com", 1])).toBe(false);
      expect(await rejects(client, INSERT_LOGIN, [randomUUID(), "user", bob, bob, "github.com", 1])).toBe(false);
    });
  });

  test.skipIf(!DB_REACHABLE)("one history row per URL; deleting the person or project removes their rows", async () => {
    await inScratchSchema(async (client) => {
      const user = await newId(client, "users");
      const project = await newId(client, "projects");
      const insertVisit = "INSERT INTO browser_history (project_id, user_id, url, title) VALUES ($1, $2, $3, '')";
      expect(await rejects(client, insertVisit, [project, user, "https://a.test/"])).toBe(false);
      expect(await rejects(client, insertVisit, [project, user, "https://a.test/"])).toBe(true);
      expect(await rejects(client, insertVisit, [project, user, ""])).toBe(true);
      await client.query("INSERT INTO browser_profiles (project_id, user_id) VALUES ($1, $2)", [project, user]);
      await client.query(INSERT_LOGIN, [randomUUID(), "user", user, user, "a.test", 1]);

      await client.query("DELETE FROM projects WHERE id = $1", [project]);
      expect((await client.query("SELECT 1 FROM browser_profiles")).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM browser_history")).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM browser_logins")).rowCount).toBe(1);

      await client.query("DELETE FROM users WHERE id = $1", [user]);
      expect((await client.query("SELECT 1 FROM browser_logins")).rowCount).toBe(0);
    });
  });
});
