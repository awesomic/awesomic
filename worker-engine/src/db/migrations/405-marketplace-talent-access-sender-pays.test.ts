import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/405-marketplace-talent-access-sender-pays.sql`).text();
const DOWN = await Bun.file(`${dir}/405-marketplace-talent-access-sender-pays.down.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** The tables 405 touches, as minimal parents. */
async function createParents(client: PgClient): Promise<void> {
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
    source TEXT NOT NULL DEFAULT 'agent'
  )`);
  await client.query("CREATE TABLE agent_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), task_id UUID)");
  await client.query("CREATE TABLE project_chat_held_posts (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
  await client.query(`CREATE TABLE app_session_payers (
    composio_session_id TEXT PRIMARY KEY,
    user_id UUID NOT NULL,
    team_id UUID,
    agent_session_id UUID
  )`);
}

/**
 * A private schema with minimal parents, then 405. The search path holds only the
 * scratch schema (no `public`), and every lookup below is schema-qualified, so the
 * real tables of the test database can never satisfy an assertion.
 */
async function inScratchSchema(run: (client: PgClient, schema: string) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `talent_payer_400_${randomUUID().replaceAll("-", "")}`;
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

describe("405 marketplace talent sender-pays migration", () => {
  test("the up migration names the objects the rollback undoes", () => {
    expect(UP).toContain("CREATE OR REPLACE FUNCTION turn_payer_team_id");
    expect(UP).toContain("CREATE OR REPLACE FUNCTION app_session_payers_record");
    expect(DOWN).toContain("DROP FUNCTION IF EXISTS turn_payer_team_id(UUID, UUID)");
    expect(DOWN).toContain("CREATE OR REPLACE FUNCTION app_session_payers_record");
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

describe.skipIf(!DB_REACHABLE)("405 part C: the sender pays in a chat filed under another team", () => {
  test("a client member pays with the client's team, and an existing app payer row is re-filed", async () => {
    await inScratchSchema(async (client) => {
      const id = async (sql: string, params: unknown[] = []) => {
        const { rows } = await client.query<{ id: string }>(sql, params);
        if (!rows[0]) throw new Error(`no row returned for ${sql}`);
        return rows[0].id;
      };
      const clientTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const talentTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const member = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [clientTeam]);
      const talent = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [talentTeam]);
      await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2), ($3, $4)", [
        member,
        clientTeam,
        talent,
        talentTeam,
      ]);
      const project = await id("INSERT INTO projects (team_id) VALUES ($1) RETURNING id", [clientTeam]);
      const chat = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
        talentTeam,
        project,
      ]);
      const own = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
        clientTeam,
        project,
      ]);
      const session = await id("INSERT INTO agent_sessions (task_id) VALUES ($1) RETURNING id", [chat]);
      await client.query("INSERT INTO app_session_payers VALUES ('cs-1', $1, $2, $3)", [member, talentTeam, session]);

      await client.query(UP);

      const payer = async (task: string, actor: string) =>
        (await client.query<{ team: string }>("SELECT turn_payer_team_id($1, $2)::text AS team", [task, actor])).rows[0]
          ?.team;
      expect(await payer(chat, member)).toBe(clientTeam);
      expect(await payer(chat, talent)).toBe(talentTeam);
      expect(await payer(own, member)).toBe(clientTeam);
      expect(await payer(own, talent)).toBe(clientTeam);
      const row = await client.query<{ team_id: string }>(
        "SELECT team_id::text FROM app_session_payers WHERE composio_session_id = 'cs-1'",
      );
      expect(row.rows[0]?.team_id).toBe(clientTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)("the rollback restores the chat's own team and drops the rule", async () => {
    await inScratchSchema(async (client, schema) => {
      const id = async (sql: string, params: unknown[] = []) => {
        const { rows } = await client.query<{ id: string }>(sql, params);
        if (!rows[0]) throw new Error(`no row returned for ${sql}`);
        return rows[0].id;
      };
      const clientTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const talentTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const member = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [clientTeam]);
      await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)", [member, clientTeam]);
      const project = await id("INSERT INTO projects (team_id) VALUES ($1) RETURNING id", [clientTeam]);
      const chat = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
        talentTeam,
        project,
      ]);

      await client.query(DOWN);
      const gone = await client.query(
        "SELECT 1 FROM pg_proc WHERE proname = 'turn_payer_team_id' AND pronamespace = $1::regnamespace",
        [schema],
      );
      expect(gone.rowCount).toBe(0);
      // The rule is gone: the chat's own team is the payer's team again.
      let refused = false;
      try {
        await client.query("SELECT turn_payer_team_id($1, $2)", [chat, member]);
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
    });
  });
});
