import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/423-designer-pays-own-team.sql`).text();
const DOWN = await Bun.file(`${dir}/423-designer-pays-own-team.down.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** Migration 382's definition of a designer and their paying team, which 423 reads. */
const TALENT_CHAT_TEAM_ID = (await Bun.file(`${dir}/382-marketplace-talent-access.sql`).text()).match(
  /CREATE OR REPLACE FUNCTION talent_chat_team_id[\s\S]*?\n\$\$;/,
)?.[0];

/** The tables 423 reads, as minimal parents, plus 382's function. */
async function createParents(client: PgClient): Promise<void> {
  if (!TALENT_CHAT_TEAM_ID) throw new Error("talent_chat_team_id not found in migration 382");
  await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
  await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID)");
  await client.query(
    "CREATE TABLE memberships (user_id UUID NOT NULL, team_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  );
  await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID)");
  await client.query(`CREATE TABLE tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    team_id UUID,
    project_id UUID REFERENCES projects(id)
  )`);
  await client.query("CREATE TABLE marketplace_tasks (task_id UUID PRIMARY KEY, primary_talent_user_id UUID)");
  await client.query("CREATE TABLE agent_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), task_id UUID)");
  await client.query(`CREATE TABLE app_session_payers (
    composio_session_id TEXT PRIMARY KEY,
    user_id UUID NOT NULL,
    team_id UUID,
    agent_session_id UUID
  )`);
  await client.query(TALENT_CHAT_TEAM_ID);
}

/** A private schema (no `public` on the search path), so the real tables can never answer. */
async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `designer_payer_423_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await createParents(client);
    await client.query(UP);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

/** A client project with a designer assigned to one of its Human tasks, and the chats around it. */
async function seed(client: PgClient) {
  const id = async (sql: string, params: unknown[] = []) => {
    const { rows } = await client.query<{ id: string }>(sql, params);
    if (!rows[0]) throw new Error(`no row returned for ${sql}`);
    return rows[0].id;
  };
  const clientTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const designerTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const member = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [clientTeam]);
  const designer = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [designerTeam]);
  const outsider = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [designerTeam]);
  await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2), ($3, $4), ($5, $4)", [
    member,
    clientTeam,
    designer,
    designerTeam,
    outsider,
  ]);
  const project = await id("INSERT INTO projects (team_id) VALUES ($1) RETURNING id", [clientTeam]);
  const humanTask = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
    clientTeam,
    project,
  ]);
  await client.query("INSERT INTO marketplace_tasks (task_id, primary_talent_user_id) VALUES ($1, $2)", [
    humanTask,
    designer,
  ]);
  const clientChat = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
    clientTeam,
    project,
  ]);
  const designerChat = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
    designerTeam,
    project,
  ]);
  const payer = async (chat: string, actor: string) =>
    (await client.query<{ team: string }>("SELECT turn_payer_team_id($1, $2)::text AS team", [chat, actor])).rows[0]
      ?.team;
  return { clientTeam, designerTeam, member, designer, outsider, clientChat, designerChat, payer };
}

describe("423 designer pays with their own team", () => {
  test("the up migration only redefines the payer rule, and the rollback restores it", () => {
    expect(UP).toContain("CREATE OR REPLACE FUNCTION turn_payer_team_id");
    expect(UP).toContain("talent_chat_team_id(t.project_id, actor)");
    expect(DOWN).toContain("CREATE OR REPLACE FUNCTION turn_payer_team_id");
    expect(DOWN.split("UPDATE app_session_payers")[0]).not.toContain("talent_chat_team_id");
    expect(DOWN).toContain("UPDATE app_session_payers");
    expect(UP).toContain("UPDATE app_session_payers");
    expect(UP).not.toMatch(/\b(drop|cascade)\b/i);
  });

  test.skipIf(!DB_REACHABLE)("applies again without error", async () => {
    await inScratchSchema(async (client) => {
      await client.query(UP);
      await client.query(UP);
    });
  });

  test.skipIf(!DB_REACHABLE)("a designer pays with their own team, also in the client's chat", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      expect(await s.payer(s.clientChat, s.designer)).toBe(s.designerTeam);
      expect(await s.payer(s.designerChat, s.designer)).toBe(s.designerTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)("a client member keeps paying with the client's team in both chats", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      expect(await s.payer(s.clientChat, s.member)).toBe(s.clientTeam);
      expect(await s.payer(s.designerChat, s.member)).toBe(s.clientTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)("a designer who is also on the client's team is a member: the team pays", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)", [s.designer, s.clientTeam]);
      expect(await s.payer(s.clientChat, s.designer)).toBe(s.clientTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)("someone with no designer grant keeps the chat's team", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      expect(await s.payer(s.clientChat, s.outsider)).toBe(s.clientTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "a designer's open app session in the client's chat is re-filed; a member's is not",
    async () => {
      await inScratchSchema(async (client) => {
        const s = await seed(client);
        const session = (
          await client.query<{ id: string }>("INSERT INTO agent_sessions (task_id) VALUES ($1) RETURNING id", [
            s.clientChat,
          ])
        ).rows[0]?.id;
        if (!session) throw new Error("no agent session row returned");
        await client.query(
          "INSERT INTO app_session_payers VALUES ('cs-designer', $1, $2, $3), ('cs-member', $4, $2, $3)",
          [s.designer, s.clientTeam, session, s.member],
        );
        await client.query(UP);
        const team = async (id: string) =>
          (
            await client.query<{ team_id: string }>(
              "SELECT team_id::text FROM app_session_payers WHERE composio_session_id = $1",
              [id],
            )
          ).rows[0]?.team_id;
        expect(await team("cs-designer")).toBe(s.designerTeam);
        expect(await team("cs-member")).toBe(s.clientTeam);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("the rollback bills the client's chat to the client again", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      const session = (
        await client.query<{ id: string }>("INSERT INTO agent_sessions (task_id) VALUES ($1) RETURNING id", [
          s.clientChat,
        ])
      ).rows[0]?.id;
      if (!session) throw new Error("no agent session row returned");
      await client.query("INSERT INTO app_session_payers VALUES ('cs-designer', $1, $2, $3)", [
        s.designer,
        s.designerTeam,
        session,
      ]);
      await client.query(DOWN);
      expect(await s.payer(s.clientChat, s.designer)).toBe(s.clientTeam);
      expect(await s.payer(s.designerChat, s.member)).toBe(s.clientTeam);
      // The reconciler bills future app charges to this row's team, so it follows the restored rule.
      const row = await client.query<{ team_id: string }>(
        "SELECT team_id::text FROM app_session_payers WHERE composio_session_id = 'cs-designer'",
      );
      expect(row.rows[0]?.team_id).toBe(s.clientTeam);
    });
  });
});
