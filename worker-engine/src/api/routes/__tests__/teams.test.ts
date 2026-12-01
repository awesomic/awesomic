import { describe, expect, mock, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError } from "@/shared/index.ts";
import { createTeamHandlers } from "../teams.ts";

const TEAM_ID = "00000000-0000-0000-0000-000000000001";
const MEMBER_ID = "00000000-0000-0000-0000-000000000003";

const CTX: AuthContext = {
  userId: "00000000-0000-0000-0000-000000000002",
  email: "owner@test.local",
  name: "Owner",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "owner",
};

const pool = {
  query: mock(async () => ({
    rows: [
      {
        id: CTX.userId,
        name: "Owner",
        email: "owner@test.local",
        role: "owner",
        avatar_url: null,
        created_at: new Date(0),
        allowed_agent_models: null,
      },
      {
        id: MEMBER_ID,
        name: "Member",
        email: "m@test.local",
        role: "member",
        avatar_url: null,
        created_at: new Date(0),
        allowed_agent_models: ["gpt-5.6-terra"],
      },
    ],
  })),
};
const billing = {
  getTeamMemberSpendLimits: async () => new Map([[MEMBER_ID, { limitUsd: 30, spentUsd: 12.5, remainingUsd: 17.5 }]]),
};

async function list(ctx: AuthContext) {
  const res = await createTeamHandlers(pool as any, billing).handleListMembers(
    new Request("http://test"),
    ctx,
    TEAM_ID,
  );
  return ((await res.json()) as { members: Record<string, unknown>[] }).members;
}

describe("GET /teams/members", () => {
  test("the owner sees each member's spending limit, and null for those without one", async () => {
    const members = await list(CTX);

    expect(members.map((m) => m.spend_limit)).toEqual([null, { limit_usd: 30, spent_usd: 12.5, remaining_usd: 17.5 }]);
  });

  test("the owner sees each member's model list, and null for those without one", async () => {
    const members = await list(CTX);

    expect(members.map((m) => m.allowed_agent_models)).toEqual([null, ["gpt-5.6-terra"]]);
  });

  test("a plain member sees the roster without anyone's spending or model list", async () => {
    const members = await list({ ...CTX, teamRole: "member" });

    expect(members.every((m) => !("spend_limit" in m))).toBe(true);
    expect(members.every((m) => !("allowed_agent_models" in m))).toBe(true);
  });

  test("an owner cannot read another team's members, or how they are restricted", async () => {
    const otherTeamPool = { query: mock(async () => ({ rows: [] })) };
    const otherTeam = "00000000-0000-0000-0000-000000000009";

    await expect(
      createTeamHandlers(otherTeamPool as any, billing).handleListMembers(new Request("http://test"), CTX, otherTeam),
    ).rejects.toThrow(ForbiddenError);
    expect(otherTeamPool.query).not.toHaveBeenCalled();
  });
});

describe("GET /teams/members for the Assign-to picker", () => {
  const PROJECT_ID = "00000000-0000-4000-8000-0000000000aa";
  const MEMBER_ROW = {
    id: MEMBER_ID,
    name: "Member",
    email: "m@test.local",
    role: "member",
    user_role: "user",
    avatar_url: null,
    created_at: new Date(0),
    allowed_agent_models: null,
    group_id: "g1",
    group_name: "Design",
    job_title: "Brand designer",
    last_assigned_by_me_at: new Date("2026-10-01T10:00:00.000Z"),
  };
  const OWNER_ROW = {
    ...MEMBER_ROW,
    id: CTX.userId,
    role: "owner",
    group_id: null,
    group_name: null,
    job_title: null,
    last_assigned_by_me_at: null,
  };

  /** A team project with view-only default access, created by `createdBy`. */
  function projectPool(opts: { projectExists?: boolean; createdBy?: string } = {}) {
    const project = {
      id: PROJECT_ID,
      team_id: TEAM_ID,
      status: "active",
      visibility: "team",
      default_access: "view",
      created_by: opts.createdBy ?? CTX.userId,
    };
    return {
      query: mock(async (sql: string) => {
        if (sql.includes("CROSS JOIN unnest")) {
          return {
            rows: [OWNER_ROW, MEMBER_ROW].map((row) => ({
              user_id: row.id,
              team_id: TEAM_ID,
              visibility: "team",
              default_access: "view",
              created_by: project.created_by,
              collaborator_role: null,
              has_project_team_membership: true,
              has_task_as_creator: false,
              viewer_scope: "team",
            })),
          };
        }
        if (sql.includes("FROM projects")) return { rows: opts.projectExists === false ? [] : [project] };
        if (sql.includes("FROM project_collaborators")) return { rows: [] };
        if (sql.includes("FROM memberships tm")) return { rows: [OWNER_ROW, MEMBER_ROW] };
        return { rows: [] };
      }),
    };
  }

  async function listFor(pool: { query: unknown }, ctx: AuthContext, query = `?project_id=${PROJECT_ID}`) {
    const res = await createTeamHandlers(pool as never).handleListMembers(
      new Request(`http://test${query}`),
      ctx,
      TEAM_ID,
    );
    return (await res.json()) as { members: Record<string, unknown>[]; viewer_can_add_to_project?: boolean };
  }

  test("every row carries the title, the group and when the viewer last assigned them", async () => {
    const body = await listFor(projectPool(), CTX, "");
    expect(body.members[1]).toMatchObject({
      job_title: "Brand designer",
      group_name: "Design",
      last_assigned_by_me_at: "2026-10-01T10:00:00.000Z",
    });
    expect(body.members[0]).toMatchObject({ job_title: null, group_name: null, last_assigned_by_me_at: null });
    expect(body.members[0]).not.toHaveProperty("project_access");
    expect(body).not.toHaveProperty("viewer_can_add_to_project");
  });

  test("with a project, each member's access and whether the viewer may add them", async () => {
    const body = await listFor(projectPool(), CTX);
    // The owner edits everything; a plain member only views a view-only team project.
    expect(body.members.map((member) => member.project_access)).toEqual(["edit", "view"]);
    expect(body.viewer_can_add_to_project).toBe(true);
  });

  test("a viewer who only views the project cannot add anyone", async () => {
    const memberCtx: AuthContext = { ...CTX, userId: MEMBER_ID, teamRole: "member" };
    const body = await listFor(projectPool(), memberCtx);
    expect(body.viewer_can_add_to_project).toBe(false);
  });

  test("a project the viewer cannot open answers 404, and a bad id 400", async () => {
    await expect(listFor(projectPool({ projectExists: false }), CTX)).rejects.toMatchObject({ statusCode: 404 });
    await expect(listFor(projectPool(), CTX, "?project_id=nope")).rejects.toMatchObject({ statusCode: 400 });
  });
});
