import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/324-marketplace-task-projects.sql").text();
const down = await Bun.file("src/db/migrations/324-marketplace-task-projects.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `task_projects_300_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(`CREATE TABLE project_collaborators (
      project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      UNIQUE (project_id, user_id)
    )`);
    await client.query(up);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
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

const ASSIGN = `INSERT INTO marketplace_task_assignments (task_hash, marketplace_talent_id, role) VALUES ($1, $2, $3)`;

describe("324 marketplace task projects migration", () => {
  test("drops everything it adds", () => {
    expect(down).toContain("DROP TABLE IF EXISTS marketplace_task_assignments");
    expect(down).toContain("DROP COLUMN IF EXISTS source");
    expect(down).toContain("DROP COLUMN IF EXISTS marketplace_task_hash");
    expect(down).toContain("DROP COLUMN IF EXISTS shared_credits_enabled");
  });

  test.skipIf(!DB_REACHABLE)("teams start disabled and existing collaborators read as manual", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ shared_credits_enabled: boolean }>(
        "INSERT INTO teams DEFAULT VALUES RETURNING shared_credits_enabled",
      );
      expect(team.rows[0]?.shared_credits_enabled).toBe(false);
      const project = await client.query<{ id: string }>("INSERT INTO projects DEFAULT VALUES RETURNING id");
      const user = await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id");
      const collaborator = await client.query<{ source: string }>(
        "INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor') RETURNING source",
        [project.rows[0]!.id, user.rows[0]!.id],
      );
      expect(collaborator.rows[0]?.source).toBe("manual");
      expect(
        await rejects(client, "UPDATE project_collaborators SET source = 'invited' WHERE project_id = $1", [
          project.rows[0]!.id,
        ]),
      ).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("one project per task, and its assignments go with it", async () => {
    await inScratchSchema(async (client) => {
      const project = await client.query<{ id: string }>(
        "INSERT INTO projects (marketplace_task_hash) VALUES ('t1') RETURNING id",
      );
      expect(await rejects(client, "INSERT INTO projects (marketplace_task_hash) VALUES ('t1')", [])).toBe(true);
      await client.query("INSERT INTO projects DEFAULT VALUES");
      await client.query("INSERT INTO projects DEFAULT VALUES");

      await client.query(ASSIGN, ["t1", "77", "primary"]);
      expect(await rejects(client, ASSIGN, ["t1", "77", "alternative"])).toBe(true);
      expect(await rejects(client, ASSIGN, ["t1", "78", "designer"])).toBe(true);
      expect(await rejects(client, ASSIGN, ["t1", "0", "primary"])).toBe(true);
      expect(await rejects(client, ASSIGN, ["unknown-task", "78", "primary"])).toBe(true);

      await client.query("DELETE FROM projects WHERE id = $1", [project.rows[0]!.id]);
      const left = await client.query("SELECT 1 FROM marketplace_task_assignments");
      expect(left.rowCount).toBe(0);
    });
  });
});
