/**
 * Projects routes — unit tests for pure validation helpers. The slug rule is the projects
 * module's own (`modules/projects/__tests__/project-domain.test.ts`).
 *
 * DB-backed happy-path tests (HTTP integration + auth) land with the real
 * server wiring in T1.A.7 + matching teams.test.ts pattern. This file
 * covers the synchronous logic: name/visibility validation.
 */

import { describe, expect, test } from "bun:test";
import { CLOUD_RUNNER_NAME } from "@/runtime/runtime-wire.ts";
import type { ProjectWorkspaceRolloutRow } from "../../../workspace-rollout/workspace-project-rollout-state.ts";
import { createProjectsRoutesComposition } from "../../projects-routes-composition.ts";
import { createProjectsRoutes, parseProjectTasksLimit } from "../projects.ts";

/** A query of the collaborator rows themselves; a project read embeds them in its access check too. */
const readsCollaborators = (sql: string) =>
  sql.includes("FROM project_collaborators") && !sql.includes("FROM projects p");

const PROJECT_ID = "00000000-0000-0000-0000-000000000123";
const TEAM_ID = "00000000-0000-0000-0000-000000000001";
const USER_ID = "00000000-0000-0000-0000-000000000002";

function projectRow(
  workspaceModelEnabled: boolean,
  overrides: { id?: string; name?: string; createdBy?: string } = {},
) {
  return {
    id: overrides.id ?? PROJECT_ID,
    team_id: TEAM_ID,
    name: overrides.name ?? "Launch",
    slug: "launch",
    description: null,
    visibility: "team",
    default_access: "edit",
    kind: "standard",
    status: "active",
    cover_image_path: null,
    workspace_model_enabled: workspaceModelEnabled,
    created_by: overrides.createdBy ?? USER_ID,
    created_by_name: "Creator",
    created_at: "2026-04-26T10:00:00Z",
    updated_at: "2026-04-26T10:00:00Z",
    archived_at: null,
    collaborator_role: null,
  };
}

const AUTH_CONTEXT = {
  userId: USER_ID,
  email: "creator@example.com",
  name: "Creator",
  userRole: "user",
  sessionToken: "session",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "member",
};

const ADMIN_CONTEXT = {
  ...AUTH_CONTEXT,
  userRole: "admin",
};

describe("parseProjectTasksLimit", () => {
  test("null → default 50", () => {
    expect(parseProjectTasksLimit(null)).toBe(50);
  });

  test("valid integer in range", () => {
    expect(parseProjectTasksLimit("25")).toBe(25);
    expect(parseProjectTasksLimit("1")).toBe(1);
    expect(parseProjectTasksLimit("200")).toBe(200);
  });

  test("rejects zero, negatives, and over-range", () => {
    expect(() => parseProjectTasksLimit("0")).toThrow(/1 and 200/);
    expect(() => parseProjectTasksLimit("-5")).toThrow();
    expect(() => parseProjectTasksLimit("201")).toThrow();
  });

  test("rejects non-integer inputs (floats, garbage, trailing chars)", () => {
    expect(() => parseProjectTasksLimit("12.5")).toThrow();
    expect(() => parseProjectTasksLimit("abc")).toThrow();
    expect(() => parseProjectTasksLimit("25x")).toThrow();
  });
});

describe("listProjects favorites", () => {
  test("returns favorite state from a caller-scoped join", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const userId = "00000000-0000-0000-0000-000000000002";
    const teamId = "00000000-0000-0000-0000-000000000001";
    const projectId = "00000000-0000-0000-0000-000000000123";
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("ORDER BY p.updated_at DESC")) {
          return {
            rows: [
              {
                id: projectId,
                team_id: teamId,
                name: "Favorite",
                slug: "favorite",
                description: null,
                visibility: "team",
                default_access: "view",
                kind: "standard",
                status: "active",
                cover_image_path: null,
                created_by: userId,
                created_by_name: "Creator",
                created_at: "2026-04-26T10:00:00Z",
                updated_at: "2026-04-26T10:00:00Z",
                archived_at: null,
                collaborator_role: null,
                is_favorite: true,
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    const routes = createProjectsRoutes(pool as never);

    const response = await routes.listProjects(new Request("http://x/projects"), {
      userId,
      email: "creator@example.com",
      name: "Creator",
      userRole: "user",
      sessionToken: "session",
      teamId,
      teamName: "Team",
      teamRole: "member",
    });

    expect(await response.json()).toMatchObject({
      projects: [{ id: projectId, is_favorite: true }],
    });
    const projectListQuery = calls.find((call) => call.sql.includes("ORDER BY p.updated_at DESC"));
    expect(projectListQuery?.sql).toContain("LEFT JOIN project_favorites pf");
    expect(projectListQuery?.sql).toContain("pf.user_id = $2");
    expect(projectListQuery?.params).toEqual([teamId, userId]);
  });
});

describe("createProject", () => {
  test("defaults new projects to team visibility when no selection is provided", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("INSERT INTO projects")) {
          return { rows: [{ id: "00000000-0000-0000-0000-000000000123" }] };
        }
        if (sql.includes("INSERT INTO project_workspace_rollout_state")) {
          return { rows: [{ ...operatorRolloutRow(), origin: "native_project", state: "applied" }] };
        }
        if (sql.includes("INSERT INTO project_workspace_rollout_events")) {
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO project_activity_events")) {
          return { rows: [] };
        }
        if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
          return {
            rows: [
              {
                id: "00000000-0000-0000-0000-000000000123",
                team_id: "00000000-0000-0000-0000-000000000001",
                name: "Launch",
                slug: "launch",
                description: null,
                visibility: "team",
                default_access: "edit",
                kind: "standard",
                status: "active",
                cover_image_path: null,
                created_by: "00000000-0000-0000-0000-000000000002",
                created_by_name: "Creator",
                created_at: "2026-04-26T10:00:00Z",
                updated_at: "2026-04-26T10:00:00Z",
                archived_at: null,
                collaborator_role: null,
              },
            ],
          };
        }
        if (sql.includes("FROM projects p") && sql.includes("JOIN users u ON u.id = p.created_by")) {
          return { rows: [] };
        }
        if (readsCollaborators(sql)) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    Object.assign(pool, { connect: async () => ({ query: pool.query, release() {} }) });
    const routes = createProjectsRoutes(pool as never);

    const res = await routes.createProject(
      new Request("http://x/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Launch" }),
      }),
      {
        userId: "00000000-0000-0000-0000-000000000002",
        email: "creator@example.com",
        name: "Creator",
        userRole: "user",
        sessionToken: "session",
        teamId: "00000000-0000-0000-0000-000000000001",
        teamName: "Team",
        teamRole: "member",
      },
    );

    expect(res.status).toBe(201);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO projects"));
    expect(insert?.params[4]).toBe("team");
  });

  test("honors explicit private project visibility", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("INSERT INTO projects")) {
          return { rows: [{ id: "00000000-0000-0000-0000-000000000124" }] };
        }
        if (sql.includes("INSERT INTO project_workspace_rollout_state")) {
          return { rows: [{ ...operatorRolloutRow(), origin: "native_project", state: "applied" }] };
        }
        if (sql.includes("INSERT INTO project_workspace_rollout_events")) {
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO project_activity_events")) {
          return { rows: [] };
        }
        if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
          return {
            rows: [
              {
                id: "00000000-0000-0000-0000-000000000124",
                team_id: "00000000-0000-0000-0000-000000000001",
                name: "Private Launch",
                slug: "private-launch",
                description: null,
                visibility: "private",
                default_access: "edit",
                kind: "standard",
                status: "active",
                cover_image_path: null,
                created_by: "00000000-0000-0000-0000-000000000002",
                created_by_name: "Creator",
                created_at: "2026-04-26T10:00:00Z",
                updated_at: "2026-04-26T10:00:00Z",
                archived_at: null,
                collaborator_role: null,
              },
            ],
          };
        }
        if (sql.includes("FROM projects p") && sql.includes("JOIN users u ON u.id = p.created_by")) {
          return { rows: [] };
        }
        if (readsCollaborators(sql)) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    Object.assign(pool, { connect: async () => ({ query: pool.query, release() {} }) });
    const routes = createProjectsRoutes(pool as never);

    const res = await routes.createProject(
      new Request("http://x/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Private Launch", visibility: "private" }),
      }),
      {
        userId: "00000000-0000-0000-0000-000000000002",
        email: "creator@example.com",
        name: "Creator",
        userRole: "user",
        sessionToken: "session",
        teamId: "00000000-0000-0000-0000-000000000001",
        teamName: "Team",
        teamRole: "member",
      },
    );

    expect(res.status).toBe(201);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO projects"));
    expect(insert?.params[4]).toBe("private");
  });

  test("atomically creates a workspace-native project and direct applied authority", async () => {
    const harness = nativeProjectCreationHarness();
    const routes = createProjectsRoutes(harness.pool as never);

    const response = await routes.createProject(
      new Request("http://x/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Native Launch" }),
      }),
      AUTH_CONTEXT,
    );

    expect(response.status).toBe(201);
    expect((await response.json()).project.workspace_model_enabled).toBe(true);
    const projectInsert = harness.calls.find((sql) => sql.includes("INSERT INTO projects"));
    expect(projectInsert).toContain("workspace_model_enabled");
    expect(projectInsert).toContain("TRUE");
    expect(harness.state()).toEqual({
      projectInserted: true,
      workspaceModelEnabled: true,
      rollout: { origin: "native_project", state: "applied", events: 1 },
      transactions: ["BEGIN", "COMMIT"],
    });
  });

  test("rolls back the project insert when native authority seeding fails", async () => {
    const harness = nativeProjectCreationHarness({ failNativeSeed: true });
    const routes = createProjectsRoutes(harness.pool as never);

    await expect(
      routes.createProject(
        new Request("http://x/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Broken Native Launch" }),
        }),
        AUTH_CONTEXT,
      ),
    ).rejects.toThrow("Project workspace rollout transaction failed");

    expect(harness.state()).toEqual({
      projectInserted: false,
      workspaceModelEnabled: false,
      rollout: null,
      transactions: ["BEGIN", "ROLLBACK"],
    });
  });
});

describe("updateProject workspace model flag", () => {
  test("accepts a native origin already applied by creation", async () => {
    const harness = workspaceFlagHarness(false, "applied", "native_project");
    const routes = createProjectsRoutes(harness.pool as never);

    const response = await routes.updateProject(
      new Request(`http://x/projects/${PROJECT_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_model_enabled: true }),
      }),
      ADMIN_CONTEXT,
    );

    expect(response.status).toBe(200);
    expect(harness.state()).toMatchObject({ enabled: true, rollout: "enabled" });
  });

  test("reads two projects in one team with independent flag values", async () => {
    const secondProjectId = "00000000-0000-0000-0000-000000000124";
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM projects p") && sql.includes("WHERE p.team_id = $1")) {
          return {
            rows: [projectRow(false), projectRow(true, { id: secondProjectId, name: "Second project" })],
          };
        }
        if (sql.includes("FROM projects p") && sql.includes("JOIN users u ON u.id = p.created_by")) {
          return { rows: [] };
        }
        if (readsCollaborators(sql)) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    const routes = createProjectsRoutes(pool as never);

    const response = await routes.listProjects(new Request("http://x/projects"), AUTH_CONTEXT);
    const body = await response.json();

    expect(
      body.projects.map((project: { id: string; workspace_model_enabled: boolean }) => [
        project.id,
        project.workspace_model_enabled,
      ]),
    ).toEqual([
      [PROJECT_ID, false],
      [secondProjectId, true],
    ]);
  });

  test("allows a platform admin to manually enable one applied project", async () => {
    const harness = workspaceFlagHarness(false, "applied");
    const routes = createProjectsRoutes(harness.pool as never);

    const response = await routes.updateProject(
      new Request(`http://x/projects/${PROJECT_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_model_enabled: true }),
      }),
      ADMIN_CONTEXT,
    );
    expect(response.status).toBe(200);
    expect(harness.state()).toEqual({ enabled: true, name: "Launch", rollout: "enabled", events: 1 });
    expect(harness.auditActors).toEqual([{ kind: "user", userId: USER_ID }]);
    expect(harness.transactions).toEqual(["BEGIN", "COMMIT"]);
  });

  test("keeps a migrated project fail-closed before apply and rolls the complete mixed patch back", async () => {
    const harness = workspaceFlagHarness(false, "quiesced", "migrated_project");
    const routes = createProjectsRoutes(harness.pool as never);

    await expect(
      routes.updateProject(
        new Request(`http://x/projects/${PROJECT_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace_model_enabled: true, name: "Must not persist" }),
        }),
        ADMIN_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_NOT_APPLIED" });

    expect(harness.state()).toEqual({ enabled: false, name: "Launch", rollout: "quiesced", events: 0 });
    expect(harness.calls.some((call) => call.sql.includes("UPDATE projects SET"))).toBe(false);
    expect(harness.transactions).toEqual(["BEGIN", "ROLLBACK"]);
  });

  test("flag-off is always allowed and atomically rolls enabled state back", async () => {
    const harness = workspaceFlagHarness(true, "enabled");
    const routes = createProjectsRoutes(harness.pool as never);

    const response = await routes.updateProject(
      new Request(`http://x/projects/${PROJECT_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_model_enabled: false, name: "Rolled back" }),
      }),
      ADMIN_CONTEXT,
    );

    expect(response.status).toBe(200);
    expect(harness.state()).toEqual({ enabled: false, name: "Rolled back", rollout: "rolled_back", events: 1 });
    expect(harness.auditActors).toEqual([{ kind: "user", userId: USER_ID }]);
    expect(harness.transactions).toEqual(["BEGIN", "COMMIT"]);
  });

  test("validates a mixed patch completely before mutating the flag", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("SELECT id, team_id, status, visibility")) {
          return { rows: [projectRow(false)] };
        }
        if (readsCollaborators(sql) && sql.includes("user_id = $2")) {
          return { rows: [] };
        }
        if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
          return { rows: [projectRow(false)] };
        }
        return { rows: [] };
      },
    };
    const routes = createProjectsRoutes(pool as never);

    await expect(
      routes.updateProject(
        new Request(`http://x/projects/${PROJECT_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace_model_enabled: true, name: " " }),
        }),
        ADMIN_CONTEXT,
      ),
    ).rejects.toThrow("name must be non-empty");
    expect(calls.some((call) => call.sql.includes("UPDATE projects SET"))).toBe(false);
  });

  test("rejects an ordinary project owner before mutating the flag", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("SELECT id, team_id, status, visibility")) {
          return { rows: [projectRow(false)] };
        }
        if (readsCollaborators(sql) && sql.includes("user_id = $2")) {
          return { rows: [] };
        }
        if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
          return { rows: [projectRow(false)] };
        }
        return { rows: [] };
      },
    };
    const routes = createProjectsRoutes(pool as never);

    await expect(
      routes.updateProject(
        new Request(`http://x/projects/${PROJECT_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace_model_enabled: true }),
        }),
        AUTH_CONTEXT,
      ),
    ).rejects.toThrow("Platform admin access required");
    expect(calls.some((call) => call.sql.includes("UPDATE projects SET"))).toBe(false);
  });
});

describe("project archive site lifecycle", () => {
  test(`the server composition forwards ${CLOUD_RUNNER_NAME} project retirement into project routes`, async () => {
    const retired: string[] = [];
    const harness = projectArchiveHarness();
    const routes = createProjectsRoutesComposition(
      {
        pool: harness.pool as never,
        retireCloudRunnerProjectRunners: async (projectId: string) => {
          retired.push(projectId);
          return true;
        },
      },
      {},
    );

    await routes.deleteProject(new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }), AUTH_CONTEXT);

    expect(retired).toEqual([PROJECT_ID]);
  });

  test("DELETE commits free-domain retirement and project archive in one ordered transaction", async () => {
    const harness = projectArchiveHarness();
    const routes = createProjectsRoutes(harness.pool as never);

    const response = await routes.deleteProject(
      new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }),
      AUTH_CONTEXT,
    );

    expect(response.status).toBe(204);
    expect(harness.transactions).toEqual(["BEGIN", "COMMIT"]);
    const lock = harness.calls.findIndex((sql) => sql.includes("pg_advisory_xact_lock"));
    const projectUpdate = harness.calls.findIndex((sql) => sql.includes("UPDATE projects SET status = 'archived'"));
    const domainUpdate = harness.calls.findIndex(
      (sql) => sql.includes("UPDATE site_domains") && sql.includes("status = 'disabled'"),
    );
    expect(lock).toBeGreaterThan(-1);
    expect(projectUpdate).toBeGreaterThan(lock);
    expect(domainUpdate).toBeGreaterThan(lock);
    expect(harness.state()).toEqual({ archived: true, freeDomainDisabled: true });
  });

  test("archiving retires the project's shared VM after the archive commits, and a failed archive does not", async () => {
    const retired: string[] = [];
    const retireProjectVm = async (projectId: string) => {
      retired.push(projectId);
    };
    const archived = projectArchiveHarness();
    const response = await createProjectsRoutes(archived.pool as never, undefined, { retireProjectVm }).deleteProject(
      new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }),
      AUTH_CONTEXT,
    );
    expect(response.status).toBe(204);
    expect(retired).toEqual([PROJECT_ID]);

    const failed = projectArchiveHarness({ failDomainRetirement: true });
    await expect(
      createProjectsRoutes(failed.pool as never, undefined, { retireProjectVm }).deleteProject(
        new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }),
        AUTH_CONTEXT,
      ),
    ).rejects.toThrow("domain retirement failed");
    expect(retired).toEqual([PROJECT_ID]);
  });

  test("re-archiving an archived project never retires its VM again", async () => {
    const retired: string[] = [];
    const harness = projectArchiveHarness();
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      retireProjectVm: async (projectId) => {
        retired.push(projectId);
      },
    });
    await routes.deleteProject(new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }), AUTH_CONTEXT);
    expect(retired).toEqual([PROJECT_ID]);
    await routes.deleteProject(new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }), AUTH_CONTEXT);
    expect(retired).toEqual([PROJECT_ID]);
  });

  test("mixed archive/workspace PATCH acquires the free-domain lock before the project row lock", async () => {
    const harness = workspaceFlagHarness(false, "applied");
    const routes = createProjectsRoutes(harness.pool as never);

    const response = await routes.updateProject(
      new Request(`http://x/projects/${PROJECT_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "archived", workspace_model_enabled: true }),
      }),
      ADMIN_CONTEXT,
    );

    expect(response.status).toBe(200);
    const lock = harness.calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock"));
    const projectRowLock = harness.calls.findIndex(
      (call) => call.sql.includes("SELECT id FROM projects") && call.sql.includes("FOR UPDATE"),
    );
    const domainUpdate = harness.calls.findIndex(
      (call) => call.sql.includes("UPDATE site_domains") && call.sql.includes("status = 'disabled'"),
    );
    expect(lock).toBeGreaterThan(-1);
    expect(projectRowLock).toBeGreaterThan(lock);
    expect(domainUpdate).toBeGreaterThan(projectRowLock);
    expect(harness.transactions).toEqual(["BEGIN", "COMMIT"]);
  });

  test("free-domain retirement failure rolls back instead of leaving an inaccessible project", async () => {
    const harness = projectArchiveHarness({ failDomainRetirement: true });
    const routes = createProjectsRoutes(harness.pool as never);

    await expect(
      routes.deleteProject(new Request(`http://x/projects/${PROJECT_ID}`, { method: "DELETE" }), AUTH_CONTEXT),
    ).rejects.toThrow("domain retirement failed");

    expect(harness.transactions).toEqual(["BEGIN", "ROLLBACK"]);
    expect(harness.state()).toEqual({ archived: false, freeDomainDisabled: false });
  });
});

describe("getProject workspace rollout operator status", () => {
  test("wakes only after project access is authorized", async () => {
    const harness = getProjectHarness(null);
    const woke: string[] = [];
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      wakeProjectRuntime: (projectId) => void woke.push(projectId),
    });
    await routes.getProject(new Request(`http://x/projects/${PROJECT_ID}`), AUTH_CONTEXT);
    expect(woke).toEqual([PROJECT_ID]);

    await expect(
      routes.getProject(new Request(`http://x/projects/${PROJECT_ID}`), {
        ...AUTH_CONTEXT,
        userId: "00000000-0000-0000-0000-000000000099",
        teamId: "00000000-0000-0000-0000-000000000098",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(woke).toEqual([PROJECT_ID]);
  });

  test("platform admins receive the content-free durable status, including null when no operation exists", async () => {
    for (const rollout of [null, operatorRolloutRow()] as const) {
      const harness = getProjectHarness(rollout);
      const routes = createProjectsRoutes(harness.pool as never);
      const response = await routes.getProject(new Request(`http://x/projects/${PROJECT_ID}`), ADMIN_CONTEXT);
      const body = await response.json();

      expect(response.status).toBe(200);
      if (rollout === null) {
        expect(body.workspace_rollout).toBeNull();
      } else {
        expect(body.workspace_rollout).toMatchObject({
          operation_id: rollout.operation_id,
          cohort_key: "internal_10",
          state: "applying",
          error_code: null,
          report_fingerprint: "a".repeat(64),
          files_mutation_status: "rollout_state_fenced",
        });
        expect(body.workspace_rollout).not.toHaveProperty("project_id");
      }
      expect(harness.rolloutReads()).toBe(1);
    }
  });

  test("non-admin responses omit rollout status and do not read its authority row", async () => {
    const harness = getProjectHarness(operatorRolloutRow());
    const routes = createProjectsRoutes(harness.pool as never);
    const response = await routes.getProject(new Request(`http://x/projects/${PROJECT_ID}`), AUTH_CONTEXT);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty("workspace_rollout");
    expect(harness.rolloutReads()).toBe(0);
  });

  test("enabled operator status exposes the descriptor-convergence mutation block", async () => {
    const rollout = { ...operatorRolloutRow(), state: "enabled" as const };
    const harness = getProjectHarness(rollout);
    const routes = createProjectsRoutes(harness.pool as never);
    const body = await (await routes.getProject(new Request(`http://x/projects/${PROJECT_ID}`), ADMIN_CONTEXT)).json();
    expect(body.workspace_rollout.files_mutation_status).toBe("blocked_pending_descriptor_convergence");
  });
});

describe("getProject Files mirror note", () => {
  test("serializes files_mirror_incomplete from the project's Drive state", async () => {
    const harness = getProjectHarness(null);
    const query = harness.pool.query;
    const routes = createProjectsRoutes({
      query: async (sql: string) => {
        if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
          // Only a read that joins project_drive_state can know the flag.
          return {
            rows: [
              {
                ...projectRow(true),
                files_mirror_incomplete: sql.includes("LEFT JOIN project_drive_state ds") ? true : undefined,
              },
            ],
          };
        }
        return query(sql);
      },
    } as never);
    const body = await (await routes.getProject(new Request(`http://x/projects/${PROJECT_ID}`), AUTH_CONTEXT)).json();
    expect(body.project.files_mirror_incomplete).toBe(true);
  });
});

describe("workspace rollout operator actions", () => {
  test("enforces platform admin access and validates the bounded action contract", async () => {
    const harness = workspaceRolloutActionHarness();
    const routes = createProjectsRoutes(harness.pool as never);
    const endpoint = `http://x/projects/${PROJECT_ID}/workspace-rollout`;

    await expect(
      routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "begin_quiesce" }),
        }),
        AUTH_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "apply" }),
        }),
        ADMIN_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      routes.updateWorkspaceRollout(new Request(endpoint, { method: "POST", body: "null" }), ADMIN_CONTEXT),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "begin_quiesce", cohort_key: "Bad cohort/path" }),
        }),
        ADMIN_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "complete_quiesce" }),
        }),
        ADMIN_CONTEXT,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(harness.state()).toBeNull();
  });

  test("begins, resumes, completes, and rolls back one server-keyed operation", async () => {
    const harness = workspaceRolloutActionHarness();
    const routes = createProjectsRoutes(harness.pool as never);
    const endpoint = `http://x/projects/${PROJECT_ID}/workspace-rollout`;
    const post = (body: object) =>
      routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        ADMIN_CONTEXT,
      );

    const begun = await (await post({ action: "begin_quiesce", cohort_key: "internal_10" })).json();
    expect(begun.workspace_rollout).toMatchObject({ cohort_key: "internal_10", state: "quiescing" });
    expect(begun.workspace_rollout.operation_id).toMatch(/^[a-f0-9-]{36}$/);
    const operationId = begun.workspace_rollout.operation_id as string;

    const resumed = await (await post({ action: "begin_quiesce", operation_id: operationId })).json();
    expect(resumed.workspace_rollout.operation_id).toBe(operationId);
    expect(harness.events()).toBe(1);

    const completed = await (await post({ action: "complete_quiesce", operation_id: operationId })).json();
    expect(completed.workspace_rollout.state).toBe("quiesced");
    const rolledBack = await (await post({ action: "rollback", operation_id: operationId })).json();
    expect(rolledBack.workspace_rollout.state).toBe("rolled_back");
    expect(harness.state()).toMatchObject({ state: "rolled_back", workspace_model_enabled: false });
    expect(harness.events()).toBe(3);
  });

  test("allows an operator to abort directly from quiescing before drain", async () => {
    const harness = workspaceRolloutActionHarness();
    const routes = createProjectsRoutes(harness.pool as never);
    const endpoint = `http://x/projects/${PROJECT_ID}/workspace-rollout`;
    const begun = await (
      await routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "begin_quiesce" }),
        }),
        ADMIN_CONTEXT,
      )
    ).json();
    const rolledBack = await (
      await routes.updateWorkspaceRollout(
        new Request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "rollback", operation_id: begun.workspace_rollout.operation_id }),
        }),
        ADMIN_CONTEXT,
      )
    ).json();

    expect(rolledBack.workspace_rollout.state).toBe("rolled_back");
    expect(harness.events()).toBe(2);
  });
});

function workspaceFlagHarness(
  initialEnabled: boolean,
  initialRollout: string | null,
  origin: "migrated_project" | "native_project" = "migrated_project",
) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const transactions: string[] = [];
  let enabled = initialEnabled;
  let name = "Launch";
  let rollout = initialRollout;
  let events = 0;
  const auditActors: Array<{ kind: unknown; userId: unknown }> = [];
  const operationId = "10000000-0000-4000-8000-000000000001";
  const rolloutRow = () => ({
    project_id: PROJECT_ID,
    operation_id: operationId,
    cohort_key: "manual",
    origin,
    state: rollout,
    created_at: new Date(),
    updated_at: new Date(),
    quiesce_started_at: new Date(),
    quiesced_at: new Date(),
    apply_started_at: new Date(),
    applied_at: new Date(),
    enabled_at: rollout === "enabled" ? new Date() : null,
    rolled_back_at: rollout === "rolled_back" ? new Date() : null,
    failed_at: null,
    error_code: null,
    report_fingerprint: "a".repeat(64),
  });
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
      transactions.push(sql);
      return { rows: [] };
    }
    if (sql.includes("SELECT id FROM projects") && sql.includes("FOR UPDATE")) return { rows: [{ id: PROJECT_ID }] };
    if (sql.includes("SELECT * FROM project_workspace_rollout_state")) {
      return { rows: rollout ? [rolloutRow()] : [] };
    }
    if (sql.includes("UPDATE project_workspace_rollout_state")) {
      rollout = String(params[2]);
      return { rows: [rolloutRow()] };
    }
    if (sql.includes("INSERT INTO project_workspace_rollout_events")) {
      events++;
      auditActors.push({ kind: params[7], userId: params[8] });
      return { rows: [] };
    }
    if (sql.includes("SELECT id, team_id, status, visibility")) return { rows: [projectRow(enabled, { name })] };
    if (readsCollaborators(sql) && sql.includes("user_id = $2")) return { rows: [] };
    if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1"))
      return { rows: [projectRow(enabled, { name })] };
    if (sql.includes("UPDATE projects SET")) {
      const nextEnabled = params.find((param) => typeof param === "boolean");
      if (typeof nextEnabled === "boolean") enabled = nextEnabled;
      const nextName = params.find((param) => typeof param === "string" && param !== PROJECT_ID);
      if (typeof nextName === "string") name = nextName;
      return { rows: [projectRow(enabled, { name })] };
    }
    if (sql.includes("INSERT INTO project_activity_events") || readsCollaborators(sql)) {
      return { rows: [] };
    }
    return { rows: [] };
  };
  return {
    calls,
    transactions,
    auditActors,
    pool: { query, connect: async () => ({ query, release() {} }) },
    state: () => ({ enabled, name, rollout, events }),
  };
}

function projectArchiveHarness(options: { failDomainRetirement?: boolean } = {}) {
  const calls: string[] = [];
  const transactions: string[] = [];
  let archived = false;
  let freeDomainDisabled = false;
  let transactionSnapshot = { archived, freeDomainDisabled };
  const query = async (sql: string) => {
    calls.push(sql);
    if (sql === "BEGIN") {
      transactions.push(sql);
      transactionSnapshot = { archived, freeDomainDisabled };
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      transactions.push(sql);
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      transactions.push(sql);
      archived = transactionSnapshot.archived;
      freeDomainDisabled = transactionSnapshot.freeDomainDisabled;
      return { rows: [] };
    }
    if (sql.includes("SELECT id, team_id, status, visibility")) return { rows: [projectRow(false)] };
    if (readsCollaborators(sql)) return { rows: [] };
    if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
      return { rows: [{ ...projectRow(false), ...(archived ? { status: "archived" } : {}) }] };
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("UPDATE site_domains")) {
      if (options.failDomainRetirement) throw new Error("domain retirement failed");
      freeDomainDisabled = true;
      return { rows: [{ id: "domain-1" }] };
    }
    if (sql.includes("UPDATE projects SET status = 'archived'")) {
      archived = true;
      return { rows: [projectRow(false)] };
    }
    if (sql.includes("INSERT INTO project_activity_events")) return { rows: [] };
    return { rows: [] };
  };
  return {
    calls,
    transactions,
    pool: { query, connect: async () => ({ query, release() {} }) },
    state: () => ({ archived, freeDomainDisabled }),
  };
}

function operatorRolloutRow(): ProjectWorkspaceRolloutRow {
  return {
    project_id: PROJECT_ID,
    operation_id: "10000000-0000-4000-8000-000000000001",
    cohort_key: "internal_10",
    origin: "migrated_project",
    state: "applying",
    created_at: new Date("2026-08-02T10:00:00Z"),
    updated_at: new Date("2026-08-02T10:02:00Z"),
    quiesce_started_at: new Date("2026-08-02T10:00:00Z"),
    quiesced_at: new Date("2026-08-02T10:01:00Z"),
    apply_started_at: new Date("2026-08-02T10:02:00Z"),
    applied_at: null,
    enabled_at: null,
    rolled_back_at: null,
    failed_at: null,
    error_code: null,
    report_fingerprint: "a".repeat(64),
  };
}

function nativeProjectCreationHarness(options: { failNativeSeed?: boolean } = {}) {
  const calls: string[] = [];
  const transactions: string[] = [];
  let projectInserted = false;
  let workspaceModelEnabled = false;
  let rollout: { origin: "native_project"; state: "applied"; events: number } | null = null;
  const query = async (sql: string, _params: unknown[] = []) => {
    calls.push(sql);
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      transactions.push(sql);
      if (sql === "ROLLBACK") {
        projectInserted = false;
        workspaceModelEnabled = false;
        rollout = null;
      }
      return { rows: [] };
    }
    if (sql.startsWith("SAVEPOINT") || sql.startsWith("RELEASE SAVEPOINT") || sql.startsWith("ROLLBACK TO")) {
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO projects")) {
      projectInserted = true;
      workspaceModelEnabled = true;
      return { rows: [{ id: PROJECT_ID }] };
    }
    if (sql.includes("INSERT INTO project_workspace_rollout_state")) {
      if (options.failNativeSeed) throw new Error("native seed failed");
      rollout = { origin: "native_project", state: "applied", events: 0 };
      return {
        rows: [
          {
            ...operatorRolloutRow(),
            origin: "native_project",
            state: "applied",
            applied_at: new Date(),
          },
        ],
      };
    }
    if (sql.includes("INSERT INTO project_workspace_rollout_events")) {
      if (rollout) rollout.events++;
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO project_activity_events") || readsCollaborators(sql)) {
      return { rows: [] };
    }
    if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
      return { rows: [projectRow(workspaceModelEnabled, { name: "Native Launch" })] };
    }
    return { rows: [] };
  };
  return {
    pool: { query, connect: async () => ({ query, release() {} }) },
    calls,
    state: () => ({ projectInserted, workspaceModelEnabled, rollout, transactions }),
  };
}

function getProjectHarness(rollout: ReturnType<typeof operatorRolloutRow> | null) {
  let rolloutReadCount = 0;
  const query = async (sql: string) => {
    if (sql.includes("FROM project_workspace_rollout_state")) {
      rolloutReadCount++;
      return { rows: rollout ? [rollout] : [] };
    }
    if (sql.includes("SELECT id, team_id, status, visibility, default_access, created_by")) {
      return { rows: [projectRow(false)] };
    }
    if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) {
      return { rows: [projectRow(false)] };
    }
    if (sql.includes("SELECT\n         (SELECT COUNT(*)")) {
      return { rows: [{ file_count: "0", task_count: "0", last_updated: null }] };
    }
    return { rows: [] };
  };
  return {
    pool: { query },
    rolloutReads: () => rolloutReadCount,
  };
}

function workspaceRolloutActionHarness() {
  let current: ReturnType<typeof operatorRolloutRow> | null = null;
  let eventCount = 0;
  let workspaceModelEnabled = false;
  const rolloutRow = () => current;
  const query = async (sql: string, params: unknown[] = []) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    if (sql.includes("SELECT id, team_id, status, visibility, default_access, created_by")) {
      return { rows: [projectRow(workspaceModelEnabled)] };
    }
    if (readsCollaborators(sql)) return { rows: [] };
    if (sql.includes("SELECT id FROM projects") && sql.includes("FOR UPDATE")) return { rows: [{ id: PROJECT_ID }] };
    if (sql.includes("FROM project_workspace_rollout_state")) return { rows: current ? [current] : [] };
    if (sql.includes("INSERT INTO project_workspace_rollout_state")) {
      current = {
        ...operatorRolloutRow(),
        operation_id: String(params[1]),
        cohort_key: String(params[2]),
        state: "quiescing",
        report_fingerprint: null,
        quiesced_at: null,
        apply_started_at: null,
      };
      return { rows: [current] };
    }
    if (sql.includes("FROM agent_sessions s")) return { rows: [] };
    if (sql.includes("UPDATE projects SET workspace_model_enabled = FALSE")) {
      workspaceModelEnabled = false;
      return { rows: [] };
    }
    if (sql.includes("UPDATE project_workspace_rollout_state")) {
      if (!current) return { rows: [] };
      current = {
        ...current,
        state: (sql.includes("SET state = 'rolled_back'") ? "rolled_back" : String(params[2])) as "quiescing",
        updated_at: new Date("2026-08-02T10:03:00Z"),
      };
      return { rows: [current] };
    }
    if (sql.includes("INSERT INTO project_workspace_rollout_events")) {
      eventCount++;
      return { rows: [] };
    }
    return { rows: [] };
  };
  return {
    pool: { query, connect: async () => ({ query, release() {} }) },
    state: () => {
      const row = rolloutRow();
      return row ? { ...row, workspace_model_enabled: workspaceModelEnabled } : null;
    },
    events: () => eventCount,
  };
}

const MEMBER_ID = "00000000-0000-0000-0000-0000000000e1";

function collaboratorRemovalHarness(
  chats: Array<{ task_id: string; sandbox_name: string; session_ids: string[] }>,
  isMember = true,
) {
  let memberRow = isMember;
  const transactionSteps: string[] = [];
  const query = async (sql: string) => {
    transactionSteps.push(sql);
    if (sql.includes("UPDATE task_members")) return { rows: [{ task_id: "group-chat" }] };
    if (sql.includes("SELECT id, team_id, status, visibility")) return { rows: [projectRow(false)] };
    if (sql.includes("DELETE FROM project_collaborators")) {
      const had = memberRow;
      memberRow = false;
      return { rows: had ? [{ user_id: MEMBER_ID }] : [] };
    }
    if (sql.includes("SELECT 1 FROM project_collaborators")) return { rows: memberRow ? [{ "?column?": 1 }] : [] };
    if (readsCollaborators(sql)) return { rows: [] };
    if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) return { rows: [projectRow(false)] };
    if (sql.includes("SELECT 1 FROM tasks t")) return { rows: chats.length > 0 ? [{ "?column?": 1 }] : [] };
    if (sql.includes("array_agg(s.id")) return { rows: chats };
    return { rows: [] };
  };
  return {
    pool: { query, connect: async () => ({ query, release() {} }) },
    memberRemoved: () => !memberRow,
    transactionSteps,
  };
}

describe("deleteCollaborator chat eviction", () => {
  const removeRequest = () =>
    new Request(`http://x/projects/${PROJECT_ID}/collaborators/${MEMBER_ID}`, { method: "DELETE" });

  test("removing a collaborator keeps their group chats, which belong to the team", async () => {
    const harness = collaboratorRemovalHarness([]);
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      evictChatSessions: async () => {},
      stopProjectPreview: async () => {},
    });
    expect((await routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT)).status).toBe(200);
    expect(harness.memberRemoved()).toBe(true);
    expect(harness.transactionSteps.some((s) => s.includes("UPDATE task_members"))).toBe(false);
  });

  test("keeps the member when a chat could not be stopped, and the owner's retry evicts and removes", async () => {
    const harness = collaboratorRemovalHarness([{ task_id: "t1", sandbox_name: "chat-t1", session_ids: ["s1"] }]);
    let reachable = false;
    const evicted: string[] = [];
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      evictChatSessions: async (input) => {
        if (!reachable) throw new Error("unreachable");
        evicted.push(input.sandboxName);
      },
    });

    await expect(routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT)).rejects.toThrow("Try the removal again");
    expect(harness.memberRemoved()).toBe(false);
    expect(evicted).toEqual([]);

    reachable = true;
    const response = await routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT);
    expect(response.status).toBe(200);
    expect(evicted).toContain("chat-t1");
    expect(harness.memberRemoved()).toBe(true);
  });

  test("the removed member's in-app browser in the project is stopped", async () => {
    const harness = collaboratorRemovalHarness([]);
    const stopped: string[] = [];
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      evictChatSessions: async () => {},
      stopProjectPreview: async () => {},
      browser: {
        stopUserBrowser: async (input) => {
          stopped.push(`${input.projectId}:${input.userId}`);
        },
        forgetSite: async () => {},
      },
    });
    expect((await routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT)).status).toBe(200);
    expect(stopped).toContain(`${PROJECT_ID}:${MEMBER_ID}`);
  });

  test("a chat the member starts during removal is evicted after access is gone", async () => {
    const harness = collaboratorRemovalHarness([{ task_id: "t1", sandbox_name: "chat-t1", session_ids: ["s1"] }]);
    const evicted: string[] = [];
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      evictChatSessions: async (input) => {
        evicted.push(`${input.taskId}:${harness.memberRemoved() ? "after" : "before"}`);
      },
    });

    const response = await routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT);
    expect(response.status).toBe(200);
    expect(evicted).toContain("t1:before");
    expect(evicted).toContain("t1:after");
  });

  test("a failed last sweep still leaves the removal in the activity log", async () => {
    const harness = collaboratorRemovalHarness([{ task_id: "t1", sandbox_name: "chat-t1", session_ids: ["s1"] }]);
    const sql: string[] = [];
    const query = harness.pool.query;
    const pool = {
      ...harness.pool,
      query: async (text: string, ...rest: unknown[]) => {
        sql.push(text);
        return query(text, ...(rest as []));
      },
    };
    const routes = createProjectsRoutes(pool as never, undefined, {
      evictChatSessions: async () => {
        if (harness.memberRemoved()) throw new Error("unreachable");
      },
    });

    await expect(routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT)).rejects.toThrow();
    expect(harness.memberRemoved()).toBe(true);
    expect(sql.some((text) => text.includes("project_activity"))).toBe(true);
  });

  test("a retry after a failed last sweep still evicts the removed member's chat", async () => {
    // The membership is already gone (the delete landed), but a chat still runs.
    const harness = collaboratorRemovalHarness(
      [{ task_id: "t1", sandbox_name: "chat-t1", session_ids: ["s1"] }],
      false,
    );
    const evicted: string[] = [];
    const routes = createProjectsRoutes(harness.pool as never, undefined, {
      evictChatSessions: async (input) => {
        evicted.push(input.taskId);
      },
    });

    const response = await routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT);
    expect(response.status).toBe(200);
    expect(evicted).toContain("t1");
  });

  test("a non-collaborator with no chats in the project is not found", async () => {
    const harness = collaboratorRemovalHarness([], false);
    const routes = createProjectsRoutes(harness.pool as never, undefined, { evictChatSessions: async () => {} });
    await expect(routes.deleteCollaborator(removeRequest(), AUTH_CONTEXT)).rejects.toThrow("not found");
  });
});

describe("scripted-turn project marker", () => {
  // `projects.is_test` lets a turn run on the fake provider, so only the worker reads
  // it from the row; no project create, update or response may carry it.
  test("the project routes never read, write or return it", async () => {
    const source = await Bun.file(new URL("../projects.ts", import.meta.url)).text();
    expect(source).not.toContain("is_test");
  });
});
