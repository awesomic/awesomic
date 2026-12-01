import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/429-project-payer-team.sql`).text();
const DOWN = await Bun.file(`${dir}/429-project-payer-team.down.sql`).text();
/** Migration 428's turn rule, which 429 must answer exactly as. */
const TURN_RULE = await Bun.file(`${dir}/428-admin-pays-own-team.sql`).text();
const DB_REACHABLE = await isDbReachable();

/** Migration 382's definition of a designer and their paying team, which both rules read. */
const TALENT_CHAT_TEAM_ID = (await Bun.file(`${dir}/382-marketplace-talent-access.sql`).text()).match(
  /CREATE OR REPLACE FUNCTION talent_chat_team_id[\s\S]*?\n\$\$;/,
)?.[0];

/** The tables 428 and 429 read, as minimal parents, plus 382's function. */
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
  const schema = `project_payer_429_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await createParents(client);
    await client.query(TURN_RULE);
    await client.query(UP);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

/** A client project with a member, a designer on one of its Human tasks, a platform admin, and a cross-team editor. */
async function seed(client: PgClient) {
  const id = async (sql: string, params: unknown[] = []) => {
    const { rows } = await client.query<{ id: string }>(sql, params);
    if (!rows[0]) throw new Error(`no row returned for ${sql}`);
    return rows[0].id;
  };
  const team = () => id("INSERT INTO teams DEFAULT VALUES RETURNING id");
  const person = async (teamId: string | null, role = "user") => {
    const user = await id("INSERT INTO users (team_id, role) VALUES ($1, $2) RETURNING id", [teamId, role]);
    if (teamId) await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)", [user, teamId]);
    return user;
  };
  const clientTeam = await team();
  const designerTeam = await team();
  const adminTeam = await team();
  const member = await person(clientTeam);
  const designer = await person(designerTeam);
  const admin = await person(adminTeam, "admin");
  const outsider = await person(await team());
  const teamlessAdmin = await person(null, "admin");
  const teamlessDesigner = await person(null);
  const memberAdmin = await person(adminTeam, "admin");
  await client.query("INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)", [memberAdmin, clientTeam]);
  const project = await id("INSERT INTO projects (team_id) VALUES ($1) RETURNING id", [clientTeam]);
  for (const talent of [designer, teamlessDesigner]) {
    const humanTask = await id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [
      clientTeam,
      project,
    ]);
    await client.query("INSERT INTO marketplace_tasks (task_id, primary_talent_user_id) VALUES ($1, $2)", [
      humanTask,
      talent,
    ]);
  }
  const chat = (teamId: string, projectId: string | null) =>
    id("INSERT INTO tasks (team_id, project_id) VALUES ($1, $2) RETURNING id", [teamId, projectId]);
  const chats = [await chat(clientTeam, project), await chat(designerTeam, project), await chat(adminTeam, null)];
  const people = { member, designer, admin, outsider, teamlessAdmin, teamlessDesigner, memberAdmin };
  const payer = async (actor: string) =>
    (
      await client.query<{ team: string | null }>("SELECT project_payer_team_id($1, $2)::text AS team", [
        project,
        actor,
      ])
    ).rows[0]?.team;
  /** turn_payer_team_id for every chat and person, in a fixed order. */
  const turnAnswers = async () => {
    const answers: (string | null | undefined)[] = [];
    for (const chatId of chats) {
      for (const actor of Object.values(people)) {
        const { rows } = await client.query<{ team: string | null }>(
          "SELECT turn_payer_team_id($1, $2)::text AS team",
          [chatId, actor],
        );
        answers.push(rows[0]?.team);
      }
    }
    return answers;
  };
  return { clientTeam, designerTeam, adminTeam, people, payer, turnAnswers };
}

/** Whether a function of this name exists in the scratch schema. */
async function present(client: PgClient, signature: string): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>("SELECT to_regprocedure($1) IS NOT NULL AS present", [
    signature,
  ]);
  return rows[0]?.present === true;
}

describe("429 who pays for work in a project, from the same rule as a turn", () => {
  test.skipIf(!DB_REACHABLE)("applies again without error", async () => {
    await inScratchSchema(async (client) => {
      await client.query(UP);
      await client.query(UP);
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "the turn rule answers exactly as 428's for every person in every kind of chat",
    async () => {
      await inScratchSchema(async (client) => {
        const s = await seed(client);
        const after = await s.turnAnswers();
        await client.query(TURN_RULE);
        expect(after).toEqual(await s.turnAnswers());
        // The matrix is not vacuous: admins, designers and members get different teams in it.
        expect(new Set(after)).toEqual(new Set([s.clientTeam, s.designerTeam, s.adminTeam, null]));
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "an admin and a designer pay with their own team; a member and a cross-team editor with the project's",
    async () => {
      await inScratchSchema(async (client) => {
        const { people, ...s } = await seed(client);
        expect(await s.payer(people.admin)).toBe(s.adminTeam);
        expect(await s.payer(people.memberAdmin)).toBe(s.adminTeam);
        expect(await s.payer(people.designer)).toBe(s.designerTeam);
        expect(await s.payer(people.member)).toBe(s.clientTeam);
        expect(await s.payer(people.outsider)).toBe(s.clientTeam);
        // A designer with no team at all is not paying with their own team, as at the turn rule.
        expect(await s.payer(people.teamlessDesigner)).toBe(s.clientTeam);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "an admin with no team of their own is answered with none, never the client's",
    async () => {
      await inScratchSchema(async (client) => {
        const { people, ...s } = await seed(client);
        expect(await s.payer(people.teamlessAdmin)).toBeNull();
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("only the role on the account makes an admin", async () => {
    await inScratchSchema(async (client) => {
      const { people, ...s } = await seed(client);
      await client.query("UPDATE users SET role = 'user' WHERE id = $1", [people.admin]);
      expect(await s.payer(people.admin)).toBe(s.clientTeam);
    });
  });

  test.skipIf(!DB_REACHABLE)("the rollback restores 428's turn rule and drops 429's functions", async () => {
    await inScratchSchema(async (client) => {
      const s = await seed(client);
      const before = await s.turnAnswers();
      await client.query(DOWN);
      expect(await s.turnAnswers()).toEqual(before);
      for (const signature of [
        "project_payer_team_id(uuid, uuid)",
        "person_payer_team_id(uuid)",
        "pays_with_own_team(uuid, uuid)",
      ]) {
        expect(await present(client, signature)).toBe(false);
      }
    });
  });
});
