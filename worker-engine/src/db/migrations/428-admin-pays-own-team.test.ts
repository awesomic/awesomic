import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/428-admin-pays-own-team.sql`).text();
const DOWN = await Bun.file(`${dir}/428-admin-pays-own-team.down.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** Migration 382's definition of a designer and their paying team, which the rule reads. */
const TALENT_CHAT_TEAM_ID = (await Bun.file(`${dir}/382-marketplace-talent-access.sql`).text()).match(
  /CREATE OR REPLACE FUNCTION talent_chat_team_id[\s\S]*?\n\$\$;/,
)?.[0];

/** The tables 428 reads, as minimal parents, plus 382's function. */
async function createParents(client: PgClient): Promise<void> {
  if (!TALENT_CHAT_TEAM_ID) throw new Error("talent_chat_team_id not found in migration 382");
  await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
  await client.query(
    "CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID, role TEXT NOT NULL DEFAULT 'user')",
  );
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
  const schema = `admin_payer_428_${randomUUID().replaceAll("-", "")}`;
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

/** A client project with a designer on one of its Human tasks, a platform admin, and the chats around them. */
async function seed(client: PgClient) {
  const id = async (sql: string, params: unknown[] = []) => {
    const { rows } = await client.query<{ id: string }>(sql, params);
    if (!rows[0]) throw new Error(`no row returned for ${sql}`);
    return rows[0].id;
  };
  const clientTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const designerTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const adminTeam = await id("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const member = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [clientTeam]);
  const designer = await id("INSERT INTO users (team_id) VALUES ($1) RETURNING id", [designerTeam]);
  const admin = await id("INSERT INTO users (team_id, role) VALUES ($1, 'admin') RETURNING id", [adminTeam]);
  await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2), ($3, $4), ($5, $6)", [
    member,
    clientTeam,
    designer,
    designerTeam,
    admin,
    adminTeam,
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
  return { clientTeam, designerTeam, adminTeam, member, designer, admin, humanTask, clientChat, designerChat, payer };
}

describe("428 a platform admin pays with their own team", () => {
  test("the up migration adds the admin branch first, and the rollback removes it", () => {
    expect(UP).toContain("CREATE OR REPLACE FUNCTION turn_payer_team_id");
    expect(UP).toContain("admin_user.role = 'admin'");
    expect(UP.indexOf("WHEN admin_user.id IS NOT NULL")).toBeLessThan(UP.indexOf("talent_chat_team_id(t.project_id"));
    expect(DOWN.split("UPDATE app_session_payers")[0]).not.toContain("admin_user");
    expect(UP).not.toMatch(/\b(drop|cascade)\b/i);
  });

  test.skipIf(!DB_REACHABLE)("applies again without error", async () => {
    await inScratchSchema(async (client) => {
      await client.query(UP);
      await client.query(UP);
    });
  });

  test.skipIf(!DB_REACHABLE)("an admin with no link to the client pays with their own team in any chat", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      expect(await s.payer(s.clientChat, s.admin)).toBe(s.adminTeam);
      expect(await s.payer(s.designerChat, s.admin)).toBe(s.adminTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "an admin who is also on the client's team or its designer still pays with their own team",
    async () => {
      await inScratchSchema(async (client) => {
        const s = await seed(client);
        await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)", [s.admin, s.clientTeam]);
        expect(await s.payer(s.clientChat, s.admin)).toBe(s.adminTeam);
        await client.query("DELETE FROM memberships WHERE user_id = $1 AND team_id = $2", [s.admin, s.clientTeam]);
        await client.query("UPDATE marketplace_tasks SET primary_talent_user_id = $1 WHERE task_id = $2", [
          s.admin,
          s.humanTask,
        ]);
        expect(await s.payer(s.clientChat, s.admin)).toBe(s.adminTeam);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "an admin with no team of their own is answered with none, never the client's",
    async () => {
      await inScratchSchema(async (client) => {
        const s = await seed(client);
        await client.query("UPDATE users SET team_id = NULL WHERE id = $1", [s.admin]);
        await client.query("DELETE FROM memberships WHERE user_id = $1", [s.admin]);
        expect(await s.payer(s.clientChat, s.admin)).toBeNull();
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "members and designers keep their rules; only the role, not a team, makes an admin",
    async () => {
      await inScratchSchema(async (client) => {
        const s = await seed(client);
        expect(await s.payer(s.clientChat, s.member)).toBe(s.clientTeam);
        expect(await s.payer(s.designerChat, s.member)).toBe(s.clientTeam);
        expect(await s.payer(s.clientChat, s.designer)).toBe(s.designerTeam);
        await client.query("UPDATE users SET role = 'user' WHERE id = $1", [s.admin]);
        expect(await s.payer(s.clientChat, s.admin)).toBe(s.clientTeam);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "an admin's open app session in the client's chat is re-filed; a member's is not",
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
          "INSERT INTO app_session_payers VALUES ('cs-admin', $1, $2, $3), ('cs-member', $4, $2, $3)",
          [s.admin, s.clientTeam, session, s.member],
        );
        await client.query(UP);
        const team = async (key: string) =>
          (
            await client.query<{ team_id: string }>(
              "SELECT team_id::text FROM app_session_payers WHERE composio_session_id = $1",
              [key],
            )
          ).rows[0]?.team_id;
        expect(await team("cs-admin")).toBe(s.adminTeam);
        expect(await team("cs-member")).toBe(s.clientTeam);
        await client.query(DOWN);
        expect(await s.payer(s.clientChat, s.admin)).toBe(s.clientTeam);
        expect(await team("cs-admin")).toBe(s.clientTeam);
      });
    },
  );
});
