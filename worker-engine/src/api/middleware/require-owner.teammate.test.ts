/**
 * The shared chat-mutation guards (`requireTaskOwnerOrAdmin`,
 * `requireAgentSessionOwnerOrAdmin`) back delete, reset, rollback, stop and
 * answer routes. Being on the task's team is not enough: a teammate who only
 * views the project, or is not invited to a private project, must be refused.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import type { AuthContext } from "./auth.ts";
import {
  requireAgentSessionOwnerOrAdmin,
  requireCommentEditor,
  requireCommentResolver,
  requireTaskOwnerOrAdmin,
} from "./require-owner.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("task mutation guards honor the project role of teammates", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const otherTeamId = randomUUID();
  const projectOwnerId = randomUUID();
  const chatCreatorId = randomUUID();
  const sameTeamViewerId = randomUUID();
  const sameTeamOutsiderId = randomUUID();
  const sameTeamEditorId = randomUUID();
  const teamAdminId = randomUUID();
  const crossTeamEditorId = randomUUID();
  const privateProjectId = randomUUID();
  const viewOnlyProjectId = randomUUID();
  const tasks = {
    privateChat: randomUUID(),
    viewOnlyChat: randomUUID(),
    inboxChat: randomUUID(),
    viewersOwnChat: randomUUID(),
  };
  const sessions = {
    privateChat: randomUUID(),
    viewOnlyChat: randomUUID(),
    inboxChat: randomUUID(),
    viewersOwnChat: randomUUID(),
  };

  beforeAll(async () => {
    pool = await getTestPool();
    for (const id of [teamId, otherTeamId]) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Northwind Studio', $2)`, [
        id,
        `teammate-guard-${id}`,
      ]);
    }
    const users: Array<[string, string]> = [
      [projectOwnerId, teamId],
      [chatCreatorId, teamId],
      [sameTeamViewerId, teamId],
      [sameTeamOutsiderId, teamId],
      [sameTeamEditorId, teamId],
      [teamAdminId, teamId],
      [crossTeamEditorId, otherTeamId],
    ];
    for (const [userId, userTeamId] of users) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        userId,
        `teammate-guard-${userId}@test.local`,
        userTeamId,
      ]);
    }
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $3, 'Launch site', $4, 'private', 'edit', $6),
              ($2, $3, 'Brand refresh', $5, 'team', 'view', $6)`,
      [
        privateProjectId,
        viewOnlyProjectId,
        teamId,
        `launch-${privateProjectId}`,
        `brand-${viewOnlyProjectId}`,
        projectOwnerId,
      ],
    );
    await pool.query(
      `INSERT INTO project_collaborators (project_id, user_id, role)
       VALUES ($1, $3, 'viewer'), ($1, $4, 'editor'), ($2, $4, 'editor')`,
      [privateProjectId, viewOnlyProjectId, sameTeamViewerId, crossTeamEditorId],
    );
    // The cross-team editor still belongs to the project's team while working from their own.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      teamId,
      crossTeamEditorId,
    ]);
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      viewOnlyProjectId,
      sameTeamEditorId,
    ]);
    // The chats' creator edits both projects, as starting a chat in a project requires.
    await pool.query(
      `INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $3, 'editor'), ($2, $3, 'editor')`,
      [privateProjectId, viewOnlyProjectId, chatCreatorId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'Pricing page', $5, $6, $7),
              ($2, 'Logo options', $5, $6, $8),
              ($3, 'Quick question', $5, $6, NULL),
              ($4, 'Hero copy ideas', $5, $9, $7)`,
      [
        tasks.privateChat,
        tasks.viewOnlyChat,
        tasks.inboxChat,
        tasks.viewersOwnChat,
        teamId,
        chatCreatorId,
        privateProjectId,
        viewOnlyProjectId,
        sameTeamViewerId,
      ],
    );
    for (const key of Object.keys(tasks) as Array<keyof typeof tasks>) {
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/workspace/fixture')`,
        [sessions[key], tasks[key]],
      );
    }
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [Object.values(tasks)]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = ANY($1::uuid[])`, [
      [privateProjectId, viewOnlyProjectId],
    ]);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[privateProjectId, viewOnlyProjectId]]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [[teamId, otherTeamId]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[teamId, otherTeamId]]);
  });

  function ctx(userId: string, userTeamId: string | null, teamRole: AuthContext["teamRole"] = "member"): AuthContext {
    return {
      userId,
      email: "teammate-guard@test.local",
      name: "teammate guard",
      userRole: "user",
      sessionToken: "token",
      teamId: userTeamId,
      teamName: userTeamId ? "Northwind Studio" : null,
      teamRole,
    };
  }

  async function expectAllowed(chat: keyof typeof tasks, actor: AuthContext) {
    await expect(requireTaskOwnerOrAdmin(pool, tasks[chat], actor)).resolves.toBeUndefined();
    await expect(requireAgentSessionOwnerOrAdmin(pool, sessions[chat], actor)).resolves.toBeUndefined();
  }

  async function expectRefused(chat: keyof typeof tasks, actor: AuthContext) {
    await expect(requireTaskOwnerOrAdmin(pool, tasks[chat], actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(requireAgentSessionOwnerOrAdmin(pool, sessions[chat], actor)).rejects.toMatchObject({
      statusCode: 403,
    });
  }

  test("refuses a teammate invited to a private project only as a viewer", async () => {
    await expectRefused("privateChat", ctx(sameTeamViewerId, teamId));
  });

  test("refuses a teammate who is not invited to a private project", async () => {
    await expectRefused("privateChat", ctx(sameTeamOutsiderId, teamId));
  });

  test("refuses a teammate on a team project whose default access is view", async () => {
    await expectRefused("viewOnlyChat", ctx(sameTeamOutsiderId, teamId));
  });

  // Whether a viewer may run the agent in a chat they created is the creator rule
  // of `authorizeTaskAccess` (pinned in `__tests__/viewer-agent-access.test.ts`).
  // This guard adds no teammate or creator shortcut of its own on top of it.
  test("leaves a project viewer's own chat to the shared task access rule", async () => {
    const viewer = ctx(sameTeamViewerId, teamId);
    const editAccess = await authorizeTaskAccess(
      pool,
      { id: null, createdBy: sameTeamViewerId, teamId, projectId: privateProjectId },
      viewer,
      "edit",
    );
    const passes = (guard: Promise<void>) =>
      guard.then(
        () => true,
        () => false,
      );
    expect(await passes(requireTaskOwnerOrAdmin(pool, tasks.viewersOwnChat, viewer))).toBe(editAccess);
    expect(await passes(requireAgentSessionOwnerOrAdmin(pool, sessions.viewersOwnChat, viewer))).toBe(editAccess);
  });

  test("allows a teammate with an editor role on the project", async () => {
    await expectAllowed("viewOnlyChat", ctx(sameTeamEditorId, teamId));
  });

  test("allows the chat's creator who edits the project, and the project owner", async () => {
    await expectAllowed("privateChat", ctx(chatCreatorId, teamId));
    await expectAllowed("viewOnlyChat", ctx(chatCreatorId, teamId));
    await expectAllowed("privateChat", ctx(projectOwnerId, teamId));
  });

  test("allows a team admin on the team's private project", async () => {
    await expectAllowed("privateChat", ctx(teamAdminId, teamId, "admin"));
  });

  test("allows a global admin from no team", async () => {
    await expectAllowed("privateChat", { ...ctx(randomUUID(), null), userRole: "admin" });
  });

  test("allows an editor invited from another team", async () => {
    await expectAllowed("privateChat", ctx(crossTeamEditorId, otherTeamId));
  });

  test("allows any teammate on a chat with no project (team inbox)", async () => {
    await expectAllowed("inboxChat", ctx(sameTeamOutsiderId, teamId));
    await expectAllowed("inboxChat", ctx(sameTeamViewerId, teamId));
  });

  test("refuses a member of another team on a team-inbox chat", async () => {
    await expectRefused("inboxChat", ctx(crossTeamEditorId, otherTeamId));
  });

  test("a viewer manages their own comments but not a teammate's, and an uninvited author manages none", async () => {
    const insertComment = async (authorId: string): Promise<string> => {
      const result = await pool.query<{ id: string }>(
        `INSERT INTO agent_task_comments (task_id, text, author_id) VALUES ($1, 'Make the CTA bigger', $2) RETURNING id`,
        [tasks.privateChat, authorId],
      );
      return String(result.rows[0]?.id);
    };
    const viewersComment = await insertComment(sameTeamViewerId);
    const creatorsComment = await insertComment(chatCreatorId);
    const outsidersComment = await insertComment(sameTeamOutsiderId);
    const viewer = ctx(sameTeamViewerId, teamId);

    await expect(requireCommentEditor(pool, viewersComment, viewer)).resolves.toBeUndefined();
    await expect(requireCommentResolver(pool, viewersComment, viewer)).resolves.toBeUndefined();
    await expect(requireCommentEditor(pool, creatorsComment, viewer)).rejects.toMatchObject({ statusCode: 403 });
    await expect(requireCommentEditor(pool, outsidersComment, ctx(sameTeamOutsiderId, teamId))).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});
