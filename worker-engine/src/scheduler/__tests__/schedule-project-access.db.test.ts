import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ScheduledRunRow } from "@/scheduling/scheduling-service.ts";
import { resolveScheduleTeamId } from "../start-scheduled-turn.ts";

const DB_AVAILABLE = await isDbReachable();

type Relation = "project_creator" | "former_creator" | "team_member" | "editor" | "viewer" | "none";

type ProjectOptions = {
  visibility?: "team" | "private";
  defaultAccess?: "edit" | "view";
  projectStatus?: "active" | "archived";
};

/** A project in the client's team and a schedule a talent (in their own team) created on it. */
async function seed(
  client: PgClient,
  relation: Relation,
  { visibility = "team", defaultAccess = "edit", projectStatus = "active" }: ProjectOptions = {},
) {
  const clientTeamId = randomUUID();
  const talentTeamId = randomUUID();
  const ownerId = randomUUID();
  const talentId = randomUUID();
  const projectId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'client', $2), ($3, 'talent', $4)`, [
    clientTeamId,
    clientTeamId,
    talentTeamId,
    talentTeamId,
  ]);
  await client.query(`INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)`, [
    ownerId,
    `${ownerId}@schedule-access.test`,
    talentId,
    `${talentId}@schedule-access.test`,
  ]);
  await client.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by, visibility, default_access, status)
     VALUES ($1, $2, 'p', $3, $4, $5, $6, $7)`,
    [
      projectId,
      clientTeamId,
      projectId,
      relation === "project_creator" || relation === "former_creator" ? talentId : ownerId,
      visibility,
      defaultAccess,
      projectStatus,
    ],
  );
  // A project role needs a membership in the project's team; a former creator has none left.
  if (relation === "team_member" || relation === "project_creator" || relation === "editor") {
    await client.query(`INSERT INTO memberships (user_id, team_id) VALUES ($1, $2)`, [talentId, clientTeamId]);
  }
  if (relation === "editor" || relation === "viewer") {
    await client.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, $3)`, [
      projectId,
      talentId,
      relation,
    ]);
  }
  const schedule = await client.query<{ id: string }>(
    `INSERT INTO scheduled_runs (team_id, project_id, created_by, title, prompt, recurrence)
     VALUES ($1, $2, $3, 'daily', 'go', '{"kind":"daily","hour":9,"minute":0}') RETURNING id`,
    [talentTeamId, projectId, talentId],
  );
  const scheduleId = schedule.rows[0]?.id;
  if (!scheduleId) throw new Error("schedule insert returned no id");
  const row = {
    id: scheduleId,
    team_id: talentTeamId,
    project_id: projectId,
    created_by: talentId,
  } as ScheduledRunRow;
  const status = async () =>
    (await client.query<{ status: string }>(`SELECT status FROM scheduled_runs WHERE id = $1`, [row.id])).rows[0]
      ?.status;
  return { row, clientTeamId, status };
}

describe.skipIf(!DB_AVAILABLE)("resolveScheduleTeamId (db)", () => {
  for (const relation of ["project_creator", "team_member", "editor"] as const) {
    test(`a ${relation} keeps firing, billed to the project's team`, async () => {
      await withTx(await getTestPool(), async (client) => {
        const s = await seed(client, relation);
        expect(await resolveScheduleTeamId(client as unknown as PgPool, s.row)).toBe(s.clientTeamId);
        expect(await s.status()).toBe("active");
      });
    });
  }

  const refused: Array<[string, Relation, ProjectOptions]> = [
    ["a viewer", "viewer", {}],
    ["a creator with no access", "none", {}],
    ["a project creator removed from the project's team", "former_creator", {}],
    ["a team member of a private project they were not shared", "team_member", { visibility: "private" }],
    ["a team member when the project's default access is view", "team_member", { defaultAccess: "view" }],
    ["an editor of an archived project", "editor", { projectStatus: "archived" }],
  ];
  for (const [label, relation, project] of refused) {
    test(`${label} pauses the schedule and is refused`, async () => {
      await withTx(await getTestPool(), async (client) => {
        const s = await seed(client, relation, project);
        await expect(resolveScheduleTeamId(client as unknown as PgPool, s.row)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        expect(await s.status()).toBe("paused");
      });
    });
  }
});
