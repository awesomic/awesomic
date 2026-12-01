import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/381-marketplace-shared-credits-drop.sql`).text();
const DOWN = await Bun.file(`${dir}/381-marketplace-shared-credits-drop.down.sql`).text();
const PRIOR = await Promise.all(
  [
    "324-marketplace-task-projects.sql",
    "325-marketplace-task-project-backfills.sql",
    "326-shared-credits-split.sql",
    "327-credit-sharing-decisions.sql",
  ].map((name) => Bun.file(`${dir}/${name}`).text()),
);
const DB_REACHABLE = await isDbReachable();

const DROPPED_TABLES = [
  "marketplace_task_assignments",
  "marketplace_task_project_backfills",
  "team_credit_sharing",
  "team_credit_sharing_history",
  "credit_pool_holds",
] as const;
const DROPPED_COLUMNS = [
  ["teams", "shared_credits_enabled"],
  ["projects", "marketplace_task_hash"],
  ["usage_records", "credit_pool"],
] as const;
const DROPPED_INDEXES = [
  "idx_marketplace_task_assignments_talent",
  "idx_credit_pool_holds_team",
  "idx_team_credit_sharing_history_team",
  "projects_marketplace_task_hash_key",
] as const;

/** The tables 324-327 and 381 touch, as their defining migrations shape the columns used here. */
async function createParents(client: PgClient): Promise<void> {
  await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
  await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID)");
  await client.query(
    "CREATE TABLE memberships (user_id UUID NOT NULL, team_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  );
  await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID)");
  await client.query(`CREATE TABLE project_collaborators (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    UNIQUE (project_id, user_id)
  )`);
  await client.query("CREATE TABLE agent_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
  await client.query(`CREATE TABLE usage_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    team_id UUID REFERENCES teams(id)
  )`);
}

/**
 * A private schema with minimal parents, 324-327 applied, then 381. The search path holds
 * only the scratch schema (no `public`), and every lookup below is schema-qualified, so the
 * real tables of the test database can never satisfy an assertion.
 */
async function inScratchSchema(run: (client: PgClient, schema: string) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `shared_credits_381_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await createParents(client);
    for (const sql of PRIOR) await client.query(sql);
    await client.query(UP);
    await run(client, schema);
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

async function present(client: PgClient, schema: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of [...DROPPED_TABLES, ...DROPPED_INDEXES]) {
    const row = await client.query<{ oid: string | null }>("SELECT to_regclass($1)::text AS oid", [
      `${schema}.${name}`,
    ]);
    if (row.rows[0]?.oid) found.push(name);
  }
  for (const [table, column] of DROPPED_COLUMNS) {
    const row = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3",
      [schema, table, column],
    );
    if (row.rowCount) found.push(`${table}.${column}`);
  }
  const check = await client.query(
    "SELECT 1 FROM pg_constraint WHERE connamespace = $1::regnamespace AND conname = 'usage_records_credit_pool_check'",
    [schema],
  );
  if (check.rowCount) found.push("usage_records_credit_pool_check");
  return found;
}

describe("381 marketplace shared-credits drop migration", () => {
  test("the up migration names every object it drops", () => {
    for (const table of DROPPED_TABLES) expect(UP).toContain(`DROP TABLE IF EXISTS ${table};`);
    for (const [table, column] of DROPPED_COLUMNS) {
      expect(UP).toContain(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${column};`);
    }
    expect(UP).toContain("DROP CONSTRAINT IF EXISTS usage_records_credit_pool_check;");
    // Nothing cascades and no source column is touched: 324's project_collaborators.source stays.
    const statements = UP.replace(/--.*$/gm, "");
    expect(statements).not.toMatch(/\bsource\b/);
    expect(statements).not.toMatch(/\bcascade\b/i);
  });

  test.skipIf(!DB_REACHABLE)("drops every shared-credits object and keeps project_collaborators.source", async () => {
    await inScratchSchema(async (client, schema) => {
      expect(await present(client, schema)).toEqual([]);
      const project = await client.query<{ id: string }>("INSERT INTO projects DEFAULT VALUES RETURNING id");
      const user = await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id");
      const row = await client.query<{ source: string }>(
        "INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor') RETURNING source",
        [project.rows[0]!.id, user.rows[0]!.id],
      );
      expect(row.rows[0]?.source).toBe("manual");
      const update = "UPDATE project_collaborators SET source = $1 WHERE project_id = $2";
      expect(await rejects(client, update, ["marketplace_assignment", project.rows[0]!.id])).toBe(false);
      expect(await rejects(client, update, ["invited", project.rows[0]!.id])).toBe(true);
    });
  });

  test.skipIf(!DB_REACHABLE)("an existing usage_records row survives the drop", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `shared_credits_381_rows_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await createParents(client);
      for (const sql of PRIOR) await client.query(sql);
      const kept = await client.query<{ id: string }>(
        "INSERT INTO usage_records (credit_pool) VALUES ('talents') RETURNING id",
      );
      await client.query(UP);
      const after = await client.query("SELECT 1 FROM usage_records WHERE id = $1", [kept.rows[0]!.id]);
      expect(after.rowCount).toBe(1);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });

  test.skipIf(!DB_REACHABLE)("applies again without error", async () => {
    await inScratchSchema(async (client, schema) => {
      await client.query(UP);
      expect(await present(client, schema)).toEqual([]);
    });
  });

  test.skipIf(!DB_REACHABLE)("the rollback recreates what 324-327 defined", async () => {
    await inScratchSchema(async (client, schema) => {
      await client.query(DOWN);
      expect((await present(client, schema)).sort()).toEqual(
        [
          ...DROPPED_TABLES,
          ...DROPPED_INDEXES,
          ...DROPPED_COLUMNS.map(([table, column]) => `${table}.${column}`),
          "usage_records_credit_pool_check",
        ].sort(),
      );
      // The rollback is replay-safe too, and the up migration runs again after it.
      await client.query(DOWN);
      await client.query(UP);
      expect(await present(client, schema)).toEqual([]);
    });
  });
});
