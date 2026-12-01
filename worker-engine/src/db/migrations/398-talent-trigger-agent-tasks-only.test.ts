import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP_382 = await Bun.file(`${dir}/382-marketplace-talent-access.sql`).text();
const UP = await Bun.file(`${dir}/398-talent-trigger-agent-tasks-only.sql`).text();
const DOWN = await Bun.file(`${dir}/398-talent-trigger-agent-tasks-only.down.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** The function body between the `$$` quotes, so 382, 398 and the rollback compare line by line. */
function triggerBody(sql: string): string {
  const start = sql.indexOf("CREATE OR REPLACE FUNCTION tasks_mark_marketplace_task()");
  return sql.slice(start, sql.indexOf("END $$;", start));
}

/** Minimal parents for 382 plus 391's tasks.kind, in a private schema, then 382 and 398. */
async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `talent_trigger_390_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID)");
    await client.query(
      "CREATE TABLE memberships (user_id UUID NOT NULL, team_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    );
    await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID)");
    await client.query(`CREATE TABLE tasks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      team_id UUID,
      created_by UUID,
      project_id UUID REFERENCES projects(id),
      source TEXT NOT NULL DEFAULT 'agent',
      kind TEXT NOT NULL DEFAULT 'agent'
    )`);
    await client.query(`CREATE TABLE marketplace_tasks (
      task_id UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      marketplace_task_id BIGINT NOT NULL UNIQUE,
      hash TEXT NOT NULL UNIQUE,
      synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await client.query("CREATE TABLE marketplace_webhook_events (event_id TEXT PRIMARY KEY, event TEXT NOT NULL)");
    await client.query(UP_382);
    await client.query(UP);
    await client.query(UP);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/** A client project with a Human task whose primary talent is outside the client's team. */
async function seedAssignment(client: PgClient) {
  const one = async (sql: string, params: unknown[] = []) =>
    String((await client.query<{ id: string }>(sql, params)).rows[0]?.id);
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
  const humanTask = await one(
    "INSERT INTO tasks (team_id, created_by, project_id, source) VALUES ($1, $2, $3, 'human') RETURNING id",
    [clientTeam, owner, project],
  );
  await client.query(
    `INSERT INTO marketplace_tasks (task_id, marketplace_task_id, hash, primary_talent_user_id)
     VALUES ($1, 390, 'hash-390', $2)`,
    [humanTask, talent],
  );
  // Inserted the way the chat code does: source keeps its 'agent' default.
  const insert = async (kind: string) =>
    (
      await client.query<{ marketplace_task_id: string | null; team_id: string }>(
        `INSERT INTO tasks (team_id, created_by, project_id, kind) VALUES ($1, $2, $3, $4)
         RETURNING marketplace_task_id::text AS marketplace_task_id, team_id`,
        [clientTeam, talent, project, kind],
      )
    ).rows[0];
  return { clientTeam, talentTeam, insert };
}

describe("398 the talent trigger marks only agent chats", () => {
  test("adds only the kind condition to 382's body, and the rollback is 382's body", () => {
    expect(triggerBody(UP)).toBe(triggerBody(UP_382).replace("AND NEW.source = 'agent'", "$& AND NEW.kind = 'agent'"));
    expect(triggerBody(DOWN)).toBe(triggerBody(UP_382));
  });

  test.skipIf(!DB_REACHABLE)("a talent's thread and group chat keep the inserted team and stay unmarked", async () => {
    await inScratchSchema(async (client) => {
      const seed = await seedAssignment(client);
      const unmarked = { marketplace_task_id: null, team_id: seed.clientTeam };
      expect(await seed.insert("thread")).toEqual(unmarked);
      expect(await seed.insert("group_chat")).toEqual(unmarked);
      expect(await seed.insert("dm")).toEqual(unmarked);
    });
  });

  test.skipIf(!DB_REACHABLE)("a talent's agent chat keeps 382's marking and talent team", async () => {
    await inScratchSchema(async (client) => {
      const seed = await seedAssignment(client);
      expect(await seed.insert("agent")).toEqual({ marketplace_task_id: "390", team_id: seed.talentTeam });
    });
  });

  test.skipIf(!DB_REACHABLE)("the rollback restores 382's marking of every kind, twice over", async () => {
    await inScratchSchema(async (client) => {
      await client.query(DOWN);
      await client.query(DOWN);
      const seed = await seedAssignment(client);
      expect(await seed.insert("thread")).toEqual({ marketplace_task_id: "390", team_id: seed.talentTeam });
    });
  });
});
