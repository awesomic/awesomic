/**
 * §37 PR-1 — authorizeTaskAccess matrix (real DB).
 *
 * Proves the unified project access model gates a task's chat transcript +
 * preview by project_collaborators + visibility, not the legacy
 * owner-or-any-teammate check. Covers the full matrix and both §37 bugs:
 *   Bug A — collaborator of a private project CAN view (preview).
 *   Bug B — a teammate who is NOT a collaborator of a private project
 *           CANNOT view (chat transcript leak).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../__tests__/setup.ts";
import type { AuthContext } from "../api/middleware/auth.ts";
import { authorizeTaskAccess, resolveProjectAccess, type TaskAccessSeed } from "./collaboration.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("authorizeTaskAccess (project model)", () => {
  let pool: PgPool;
  const teamA = randomUUID();
  const teamB = randomUUID();
  const owner = randomUUID();
  const editorCollab = randomUUID();
  const viewerCollab = randomUUID();
  const teammate = randomUUID();
  const crossUser = randomUUID();
  const privateProject = randomUUID();
  const teamProject = randomUUID();
  const privTask = randomUUID();
  const privTaskByTeammate = randomUUID();
  const teamTask = randomUUID();
  const nullTask = randomUUID();
  const crossCollab = randomUUID();
  const crossCollabTask = randomUUID();
  const orphan = randomUUID();
  const orphanLegacyTask = randomUUID();
  const orphanV2Task = randomUUID();
  const removedEditor = randomUUID();
  const removedEditorTask = randomUUID();
  const viewerTask = randomUUID();
  const closingProject = randomUUID();
  const closingProjectTask = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    for (const id of [teamA, teamB]) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'ta', $2)`, [id, `ta-${id}`]);
    }
    const mkUser = (id: string, team: string) =>
      pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `u-${id}@test.local`,
        team,
      ]);
    await mkUser(owner, teamA);
    await mkUser(editorCollab, teamA);
    await mkUser(viewerCollab, teamA);
    await mkUser(teammate, teamA);
    await mkUser(crossUser, teamB);
    await mkUser(crossCollab, teamB);
    await mkUser(orphan, teamB);
    await mkUser(removedEditor, teamA);
    // Still members of teamA while working from teamB: a project role needs it.
    for (const id of [owner, crossCollab, orphan]) {
      await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [teamA, id]);
    }

    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'priv', $3, 'private', 'edit', $4)`,
      [privateProject, teamA, `priv-${privateProject}`, owner],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'team', $3, 'team', 'edit', $4)`,
      [teamProject, teamA, `team-${teamProject}`, owner],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'closing', $3, 'team', 'edit', $4)`,
      [closingProject, teamA, `closing-${closingProject}`, owner],
    );
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      privateProject,
      editorCollab,
    ]);
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      privateProject,
      removedEditor,
    ]);
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      privateProject,
      viewerCollab,
    ]);

    const mkTask = (id: string, project: string | null, createdBy: string) =>
      pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 't', $2, $3, $4)`, [
        id,
        teamA,
        createdBy,
        project,
      ]);
    await mkTask(privTask, privateProject, owner);
    await mkTask(privTaskByTeammate, privateProject, teammate);
    await mkTask(teamTask, teamProject, owner);
    await mkTask(nullTask, null, owner);
    await mkTask(removedEditorTask, privateProject, removedEditor);
    await mkTask(viewerTask, privateProject, viewerCollab);
    await mkTask(closingProjectTask, closingProject, teammate);
    // A non-member collaborator's chat belongs to the project's team (teamA).
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      privateProject,
      crossCollab,
    ]);
    await mkTask(crossCollabTask, privateProject, crossCollab);
    // Pre-v2 orphan: a legacy task (with a run) left in a former team's project.
    await mkTask(orphanLegacyTask, teamProject, orphan);
    await mkTask(orphanV2Task, privateProject, orphan);
    await pool.query(
      `INSERT INTO runs (task_id, idempotency_key, role) VALUES ($1, 'task-access-' || gen_random_uuid(), 'researcher')`,
      [orphanLegacyTask],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM runs WHERE task_id = $1`, [orphanLegacyTask]);
    await pool.query(`DELETE FROM tasks WHERE team_id = ANY($1::uuid[])`, [[teamA, teamB]]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = ANY($1::uuid[])`, [
      [privateProject, teamProject, closingProject],
    ]);
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [[teamA, teamB]]);
    await pool.query(`DELETE FROM memberships WHERE team_id = ANY($1::uuid[])`, [[teamA, teamB]]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [[teamA, teamB]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[teamA, teamB]]);
  });

  const ctx = (userId: string, teamId: string | null, overrides: Partial<AuthContext> = {}): AuthContext => ({
    userId,
    email: "u@test.local",
    name: "u",
    userRole: "user",
    sessionToken: "tok",
    teamId,
    teamName: "t",
    teamRole: "member",
    ...overrides,
  });

  /** Runs `check` with the user removed from teamA, then restores the membership. */
  async function withoutMembership(userId: string, check: () => Promise<void>): Promise<void> {
    await pool.query(`DELETE FROM memberships WHERE team_id = $1 AND user_id = $2`, [teamA, userId]);
    try {
      await check();
    } finally {
      await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [teamA, userId]);
    }
  }

  const view = (task: string, c: AuthContext) => authorizeTaskAccess(pool, taskSeed(task), c, "view");
  const edit = (task: string, c: AuthContext) => authorizeTaskAccess(pool, taskSeed(task), c, "edit");

  // task_id → seed; matches what the route guards load (created_by/team_id/project_id).
  function taskSeed(task: string): TaskAccessSeed {
    const map: Record<string, { projectId: string | null; createdBy: string }> = {
      [privTask]: { projectId: privateProject, createdBy: owner },
      [privTaskByTeammate]: { projectId: privateProject, createdBy: teammate },
      [teamTask]: { projectId: teamProject, createdBy: owner },
      [nullTask]: { projectId: null, createdBy: owner },
      [crossCollabTask]: { projectId: privateProject, createdBy: crossCollab },
      [orphanLegacyTask]: { projectId: teamProject, createdBy: orphan },
      [orphanV2Task]: { projectId: privateProject, createdBy: orphan },
      [removedEditorTask]: { projectId: privateProject, createdBy: removedEditor },
      [viewerTask]: { projectId: privateProject, createdBy: viewerCollab },
      [closingProjectTask]: { projectId: closingProject, createdBy: teammate },
    };
    const t = map[task];
    if (!t) throw new Error(`unknown task ${task}`);
    return { id: task, createdBy: t.createdBy, teamId: teamA, projectId: t.projectId };
  }

  describe("private project", () => {
    test("owner can view + edit", async () => {
      expect(await view(privTask, ctx(owner, teamA))).toBe(true);
      expect(await edit(privTask, ctx(owner, teamA))).toBe(true);
    });

    test("collaborator-editor can view + edit (Bug A: preview reachable)", async () => {
      expect(await view(privTask, ctx(editorCollab, teamA))).toBe(true);
      expect(await edit(privTask, ctx(editorCollab, teamA))).toBe(true);
    });

    test("collaborator-viewer can view but NOT edit", async () => {
      expect(await view(privTask, ctx(viewerCollab, teamA))).toBe(true);
      expect(await edit(privTask, ctx(viewerCollab, teamA))).toBe(false);
    });

    test("non-collaborator teammate is DENIED (Bug B: no transcript leak)", async () => {
      expect(await view(privTask, ctx(teammate, teamA))).toBe(false);
      expect(await edit(privTask, ctx(teammate, teamA))).toBe(false);
    });

    test("cross-team user is denied", async () => {
      expect(await view(privTask, ctx(crossUser, teamB))).toBe(false);
    });

    test("global admin can view", async () => {
      expect(await view(privTask, ctx(crossUser, teamB, { userRole: "admin" }))).toBe(true);
    });

    test("team owner/admin can view a teammate's private project", async () => {
      expect(await view(privTask, ctx(teammate, teamA, { teamRole: "owner" }))).toBe(true);
      expect(await view(privTask, ctx(teammate, teamA, { teamRole: "admin" }))).toBe(true);
    });

    // In a project the chat's workspace is the whole project tree, so a chat
    // the creator could still open would keep the private project open too.
    test("a teammate's own chat does not open a private project they hold no role in", async () => {
      expect(await view(privTaskByTeammate, ctx(teammate, teamA))).toBe(false);
      expect(await edit(privTaskByTeammate, ctx(teammate, teamA))).toBe(false);
    });

    test("a creator's own chat follows their current project role", async () => {
      expect(await edit(removedEditorTask, ctx(removedEditor, teamA))).toBe(true);
      expect(await view(viewerTask, ctx(viewerCollab, teamA))).toBe(true);
      expect(await edit(viewerTask, ctx(viewerCollab, teamA))).toBe(false);
    });
  });

  describe("revoking a same-team creator", () => {
    test("removing the collaborator closes their own chats in the private project", async () => {
      await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [
        privateProject,
        removedEditor,
      ]);
      try {
        expect(await view(removedEditorTask, ctx(removedEditor, teamA))).toBe(false);
        expect(await edit(removedEditorTask, ctx(removedEditor, teamA))).toBe(false);
      } finally {
        await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
          privateProject,
          removedEditor,
        ]);
      }
    });

    test("making a team project private closes a non-collaborator's own chats", async () => {
      expect(await edit(closingProjectTask, ctx(teammate, teamA))).toBe(true);
      await pool.query(`UPDATE projects SET visibility = 'private' WHERE id = $1`, [closingProject]);
      try {
        expect(await view(closingProjectTask, ctx(teammate, teamA))).toBe(false);
        expect(await edit(closingProjectTask, ctx(teammate, teamA))).toBe(false);
      } finally {
        await pool.query(`UPDATE projects SET visibility = 'team' WHERE id = $1`, [closingProject]);
      }
    });
  });

  describe("team-visible project (must NOT break)", () => {
    test("teammate can view + edit (default_access edit)", async () => {
      expect(await view(teamTask, ctx(teammate, teamA))).toBe(true);
      expect(await edit(teamTask, ctx(teammate, teamA))).toBe(true);
    });

    test("cross-team user is denied", async () => {
      expect(await view(teamTask, ctx(crossUser, teamB))).toBe(false);
    });
  });

  describe("no explicit project (team inbox)", () => {
    test("same-team member can view", async () => {
      expect(await view(nullTask, ctx(teammate, teamA))).toBe(true);
    });

    test("cross-team user is denied", async () => {
      expect(await view(nullTask, ctx(crossUser, teamB))).toBe(false);
    });

    test("the creator keeps their own chat from another current team while still a member", async () => {
      expect(await view(nullTask, ctx(owner, teamB))).toBe(true);
      expect(await edit(nullTask, ctx(owner, teamB))).toBe(true);
    });

    test("the creator loses their own chat once removed from its team", async () => {
      await withoutMembership(owner, async () => {
        expect(await view(nullTask, ctx(owner, teamB))).toBe(false);
        expect(await edit(nullTask, ctx(owner, teamB))).toBe(false);
      });
    });
  });

  describe("collaborator working from another current team", () => {
    test("edits the project's chats and resolves the project's team", async () => {
      expect(await edit(crossCollabTask, ctx(crossCollab, teamB))).toBe(true);
      expect(await edit(privTask, ctx(crossCollab, teamB))).toBe(true);
      expect(await resolveProjectAccess(pool, privateProject, ctx(crossCollab, teamB))).toMatchObject({
        role: "editor",
        teamId: teamA,
      });
    });

    test("loses the project and their own chats when the collaborator row is removed", async () => {
      await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [
        privateProject,
        crossCollab,
      ]);
      try {
        expect(await view(crossCollabTask, ctx(crossCollab, teamB))).toBe(false);
        expect(await edit(crossCollabTask, ctx(crossCollab, teamB))).toBe(false);
        expect((await resolveProjectAccess(pool, privateProject, ctx(crossCollab, teamB)))?.role).toBe("none");
      } finally {
        await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
          privateProject,
          crossCollab,
        ]);
      }
    });

    test("a share left behind after removal from the project's team grants nothing", async () => {
      await withoutMembership(crossCollab, async () => {
        expect(await view(crossCollabTask, ctx(crossCollab, teamB))).toBe(false);
        expect(await view(privTask, ctx(crossCollab, teamB))).toBe(false);
        expect((await resolveProjectAccess(pool, privateProject, ctx(crossCollab, teamB)))?.role).toBe("none");
      });
    });
  });

  describe("orphaned pre-v2 task owner", () => {
    test("keeps read-only access to a legacy task, never edit", async () => {
      expect(await view(orphanLegacyTask, ctx(orphan, teamB))).toBe(true);
      expect(await edit(orphanLegacyTask, ctx(orphan, teamB))).toBe(false);
    });

    test("a legacy task keeps nothing open once removed from the project's team", async () => {
      await withoutMembership(orphan, async () => {
        expect(await view(orphanLegacyTask, ctx(orphan, teamB))).toBe(false);
        expect((await resolveProjectAccess(pool, teamProject, ctx(orphan, teamB)))?.role).toBe("none");
      });
    });

    test("a v2 chat alone does not open a former team's project", async () => {
      expect(await view(orphanV2Task, ctx(orphan, teamB))).toBe(false);
      expect((await resolveProjectAccess(pool, privateProject, ctx(orphan, teamB)))?.role).toBe("none");
    });
  });
});
