import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/382-marketplace-talent-access.sql`).text();
const DOWN = await Bun.file(`${dir}/382-marketplace-talent-access.down.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** The tables 382 touches, as minimal parents. */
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
  await client.query(`CREATE TABLE tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    team_id UUID,
    created_by UUID,
    project_id UUID REFERENCES projects(id),
    source TEXT NOT NULL DEFAULT 'agent'
  )`);
  await client.query(`CREATE TABLE marketplace_tasks (
    task_id UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    marketplace_task_id BIGINT NOT NULL UNIQUE,
    hash TEXT NOT NULL UNIQUE,
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await client.query(`CREATE TABLE marketplace_webhook_events (
    event_id TEXT PRIMARY KEY,
    event TEXT NOT NULL CHECK (event IN ('task.updated', 'task.status_changed', 'timeline.changed', 'timeline.read'))
  )`);
}

/**
 * A private schema with minimal parents, then 382. The search path holds only the
 * scratch schema (no `public`), and every lookup below is schema-qualified, so the
 * real tables of the test database can never satisfy an assertion.
 */
async function inScratchSchema(run: (client: PgClient, schema: string) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `talent_access_382_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await createParents(client);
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

async function columnExists(client: PgClient, schema: string, table: string, name: string): Promise<number> {
  const result = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3",
    [schema, table, name],
  );
  return result.rowCount ?? 0;
}

/** A client team with a project and its Human task, and a talent outside that team. */
async function seedAssignment(client: PgClient) {
  const one = async (sql: string, params: unknown[] = []) =>
    (await client.query<{ id: string }>(sql, params)).rows[0]!.id;
  const clientTeam = await one("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const talentTeam = await one("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const owner = await one("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [clientTeam]);
  const talent = await one("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [talentTeam]);
  await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2), ($3, $4)", [
    owner,
    clientTeam,
    talent,
    talentTeam,
  ]);
  const project = await one("INSERT INTO projects (team_id) VALUES ($1) RETURNING id", [clientTeam]);
  const assign = async (marketplaceTaskId: number, syncedAt: string) => {
    const humanTask = await one(
      "INSERT INTO tasks (team_id, created_by, project_id, source) VALUES ($1, $2, $3, 'human') RETURNING id",
      [clientTeam, owner, project],
    );
    await client.query(
      `INSERT INTO marketplace_tasks (task_id, marketplace_task_id, hash, synced_at, primary_talent_user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [humanTask, marketplaceTaskId, `hash-${marketplaceTaskId}`, syncedAt, talent],
    );
    return humanTask;
  };
  const chat = async (createdBy: string, source = "agent") =>
    (
      await client.query<{ marketplace_task_id: string | null; team_id: string }>(
        `INSERT INTO tasks (team_id, created_by, project_id, source) VALUES ($1, $2, $3, $4)
         RETURNING marketplace_task_id::text AS marketplace_task_id, team_id`,
        [clientTeam, createdBy, project, source],
      )
    ).rows[0]!;
  return { clientTeam, talentTeam, owner, talent, project, assign, chat };
}

describe("382 marketplace talent access migration", () => {
  test("the up migration names the objects the rollback undoes", () => {
    expect(UP).toContain("ADD COLUMN IF NOT EXISTS primary_talent_user_id");
    expect(UP).toContain("ADD COLUMN IF NOT EXISTS marketplace_task_id");
    expect(UP).toContain("CREATE OR REPLACE FUNCTION talent_chat_team_id");
    expect(UP).toContain("CREATE OR REPLACE FUNCTION tasks_mark_marketplace_task");
    expect(UP).toContain("CREATE TRIGGER trg_tasks_mark_marketplace_task BEFORE INSERT ON tasks");
    expect(DOWN).toContain("DROP TRIGGER IF EXISTS trg_tasks_mark_marketplace_task ON tasks");
    expect(DOWN).toContain("DROP FUNCTION IF EXISTS talent_chat_team_id(UUID, UUID)");
    expect(DOWN).toContain("ALTER TABLE marketplace_tasks DROP COLUMN IF EXISTS primary_talent_user_id");
    // Nothing cascades: the rollback names every object it removes.
    expect(UP).not.toMatch(/\bcascade\b/i);
  });

  test.skipIf(!DB_REACHABLE)("applies again without error", async () => {
    await inScratchSchema(async (client) => {
      await client.query(UP);
      await client.query(UP);
    });
  });
});

describe("382 part B: a chat the primary talent starts is tied to its task", () => {
  test.skipIf(!DB_REACHABLE)(
    "a talent's agent chat in the project is marked and filed under the talent's team",
    async () => {
      await inScratchSchema(async (client) => {
        const seed = await seedAssignment(client);
        await seed.assign(501, "2026-10-01T00:00:00Z");
        expect(await seed.chat(seed.talent)).toEqual({ marketplace_task_id: "501", team_id: seed.talentTeam });
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("a talent with a current team but no membership row is billed to that team", async () => {
    await inScratchSchema(async (client) => {
      const seed = await seedAssignment(client);
      await seed.assign(551, "2026-10-01T00:00:00Z");
      await client.query("DELETE FROM memberships WHERE user_id = $1", [seed.talent]);
      expect(await seed.chat(seed.talent)).toEqual({ marketplace_task_id: "551", team_id: seed.talentTeam });
    });
  });

  test.skipIf(!DB_REACHABLE)("with two assignments, the newest synced_at wins", async () => {
    await inScratchSchema(async (client) => {
      const seed = await seedAssignment(client);
      await seed.assign(601, "2026-10-02T00:00:00Z");
      await seed.assign(602, "2026-10-01T00:00:00Z");
      expect((await seed.chat(seed.talent)).marketplace_task_id).toBe("601");
    });
  });

  test.skipIf(!DB_REACHABLE)("a human chat and a creator who is not the talent are not marked", async () => {
    await inScratchSchema(async (client) => {
      const seed = await seedAssignment(client);
      await seed.assign(701, "2026-10-01T00:00:00Z");
      expect(await seed.chat(seed.talent, "human")).toEqual({ marketplace_task_id: null, team_id: seed.clientTeam });
      expect(await seed.chat(seed.owner)).toEqual({ marketplace_task_id: null, team_id: seed.clientTeam });
    });
  });

  test.skipIf(!DB_REACHABLE)("a talent who is a member of the project's team keeps the project's team", async () => {
    await inScratchSchema(async (client) => {
      const seed = await seedAssignment(client);
      await seed.assign(801, "2026-10-01T00:00:00Z");
      await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)", [seed.talent, seed.clientTeam]);
      expect(await seed.chat(seed.talent)).toEqual({ marketplace_task_id: "801", team_id: seed.clientTeam });
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "admits task.assignment_changed, applies twice, and round-trips through the rollback",
    async () => {
      await inScratchSchema(async (client, schema) => {
        const event = "INSERT INTO marketplace_webhook_events (event_id, event) VALUES ($1, $2)";
        expect(await rejects(client, event, ["e1", "task.assignment_changed"])).toBe(false);
        expect(await rejects(client, event, ["e2", "task.deleted"])).toBe(true);
        await client.query(UP);
        expect(await columnExists(client, schema, "tasks", "marketplace_task_id")).toBe(1);
        expect(await columnExists(client, schema, "marketplace_tasks", "primary_talent_user_id")).toBe(1);

        await client.query(event, ["e3", "task.assignment_changed"]);
        await client.query(DOWN);
        expect(await columnExists(client, schema, "tasks", "marketplace_task_id")).toBe(0);
        expect(await columnExists(client, schema, "marketplace_tasks", "primary_talent_user_id")).toBe(0);
        expect(await rejects(client, event, ["e4", "task.assignment_changed"])).toBe(true);
        const left = await client.query(
          "SELECT 1 FROM marketplace_webhook_events WHERE event = 'task.assignment_changed'",
        );
        expect(left.rowCount).toBe(0);

        await client.query(UP);
        const seed = await seedAssignment(client);
        await seed.assign(901, "2026-10-01T00:00:00Z");
        expect((await seed.chat(seed.talent)).marketplace_task_id).toBe("901");
      });
    },
  );
});
