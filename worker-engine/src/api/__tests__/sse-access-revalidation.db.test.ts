/**
 * The periodic SSE access re-check runs the real access rules against the
 * viewer's CURRENT session row, so every revocation path closes the stream:
 * team membership removed, project made private, collaborator removed,
 * session revoked.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createSseAccessChecks, watchSseAccess } from "../sse-access-revalidation.ts";

const DB_AVAILABLE = await isDbReachable();

async function seed(client: PgClient) {
  const teamId = randomUUID();
  const otherTeamId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const collaboratorId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const videoProjectId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'client', $2), ($3, 'other', $4)`, [
    teamId,
    teamId,
    otherTeamId,
    otherTeamId,
  ]);
  await client.query(`INSERT INTO users (id, email, team_id) VALUES ($1, $4, $7), ($2, $5, $7), ($3, $6, $8)`, [
    ownerId,
    memberId,
    collaboratorId,
    `${ownerId}@sse-access.test`,
    `${memberId}@sse-access.test`,
    `${collaboratorId}@sse-access.test`,
    teamId,
    otherTeamId,
  ]);
  // The collaborator works from their own team but, like every share holder,
  // is also a member of the project's team: a share is only granted to one.
  await client.query(
    `INSERT INTO memberships (user_id, team_id, role)
     VALUES ($1, $3, 'owner'), ($2, $3, 'member'), ($4, $5, 'owner'), ($4, $3, 'member')`,
    [ownerId, memberId, teamId, collaboratorId, otherTeamId],
  );
  await client.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by, visibility, default_access)
     VALUES ($1, $2, 'p', $3, $4, 'team', 'edit')`,
    [projectId, teamId, projectId, ownerId],
  );
  await client.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
    projectId,
    collaboratorId,
  ]);
  await client.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 't', $2, $3, $4)`, [
    taskId,
    teamId,
    ownerId,
    projectId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/sse-access')`, [
    sessionId,
    taskId,
  ]);
  await client.query(`INSERT INTO video_projects (id, team_id, created_by) VALUES ($1, $2, $3)`, [
    videoProjectId,
    teamId,
    ownerId,
  ]);

  async function viewer(userId: string, teamOfUser: string, teamRole: string): Promise<AuthContext> {
    const token = `sse-${randomUUID()}`;
    await client.query(`INSERT INTO sessions (user_id, token) VALUES ($1, $2)`, [userId, token]);
    return {
      userId,
      email: `${userId}@sse-access.test`,
      name: "viewer",
      userRole: "user",
      sessionToken: token,
      teamId: teamOfUser,
      teamName: "team",
      teamRole,
    };
  }

  return {
    teamId,
    projectId,
    sessionId,
    videoProjectId,
    member: await viewer(memberId, teamId, "member"),
    collaborator: await viewer(collaboratorId, otherTeamId, "owner"),
  };
}

/** One fresh check per call — the same-session result sharing is not under test here. */
function checks(client: PgClient) {
  return createSseAccessChecks(client as unknown as PgPool);
}

describe.skipIf(!DB_AVAILABLE)("SSE access re-check (db)", () => {
  test("a removed team member loses the chat, project and video streams", async () => {
    await withTx(await getTestPool(), async (client) => {
      const s = await seed(client);
      expect(await checks(client).agentSession(s.member, s.sessionId)()).toBe(true);
      expect(await checks(client).project(s.member, s.projectId)()).toBe(true);
      expect(await checks(client).videoProject(s.member, s.videoProjectId)()).toBe(true);

      await client.query(`DELETE FROM memberships WHERE user_id = $1 AND team_id = $2`, [s.member.userId, s.teamId]);

      expect(await checks(client).agentSession(s.member, s.sessionId)()).toBe(false);
      expect(await checks(client).project(s.member, s.projectId)()).toBe(false);
      expect(await checks(client).videoProject(s.member, s.videoProjectId)()).toBe(false);
    });
  });

  test("a teammate loses the stream when the project goes private", async () => {
    await withTx(await getTestPool(), async (client) => {
      const s = await seed(client);
      await client.query(`UPDATE projects SET visibility = 'private' WHERE id = $1`, [s.projectId]);
      expect(await checks(client).agentSession(s.member, s.sessionId)()).toBe(false);
      expect(await checks(client).project(s.member, s.projectId)()).toBe(false);
    });
  });

  test("a removed cross-team collaborator loses the stream; a current one keeps it", async () => {
    await withTx(await getTestPool(), async (client) => {
      const s = await seed(client);
      expect(await checks(client).agentSession(s.collaborator, s.sessionId)()).toBe(true);
      expect(await checks(client).project(s.collaborator, s.projectId)()).toBe(true);

      await client.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [
        s.projectId,
        s.collaborator.userId,
      ]);

      expect(await checks(client).agentSession(s.collaborator, s.sessionId)()).toBe(false);
      expect(await checks(client).project(s.collaborator, s.projectId)()).toBe(false);
    });
  });

  test("a revoked session loses the stream", async () => {
    await withTx(await getTestPool(), async (client) => {
      const s = await seed(client);
      await client.query(`DELETE FROM sessions WHERE token = $1`, [s.member.sessionToken]);
      expect(await checks(client).agentSession(s.member, s.sessionId)()).toBe(false);
    });
  });

  test("a member removed from a chat thread loses the stream within one re-check", async () => {
    await withTx(await getTestPool(), async (client) => {
      const s = await seed(client);
      const groupId = randomUUID();
      const threadId = randomUUID();
      const threadSessionId = randomUUID();
      const owner = (
        await client.query<{ created_by: string }>(`SELECT created_by FROM projects WHERE id = $1`, [s.projectId])
      ).rows[0]?.created_by;
      await client.query(
        `INSERT INTO tasks (id, kind, title, team_id, created_by, project_id) VALUES ($1, 'group_chat', 'g', $2, $3, $4)`,
        [groupId, s.teamId, owner, s.projectId],
      );
      const root = (
        await client.query<{ id: string }>(
          `INSERT INTO chat_messages (task_id, author_user_id, body) VALUES ($1, $2, 'root') RETURNING id`,
          [groupId, owner],
        )
      ).rows[0]?.id;
      await client.query(
        `INSERT INTO tasks (id, kind, title, team_id, created_by, project_id, parent_task_id, root_message_id)
         VALUES ($1, 'thread', 't', $2, $3, $4, $5, $6)`,
        [threadId, s.teamId, owner, s.projectId, groupId, root],
      );
      await client.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/sse-thread')`, [
        threadSessionId,
        threadId,
      ]);
      await client.query(`INSERT INTO task_members (task_id, user_id) VALUES ($1, $2)`, [groupId, s.member.userId]);

      const check = checks(client).agentSession(s.member, threadSessionId);
      expect(await check()).toBe(true);

      await client.query(`UPDATE task_members SET left_at = NOW() WHERE task_id = $1 AND user_id = $2`, [
        groupId,
        s.member.userId,
      ]);

      // The refusal is a coded WorkerError (NOT_A_MEMBER, 403): it must read as a denial.
      const closed = new Promise<void>((resolve, reject) => {
        const stop = watchSseAccess({
          check: checks(client).agentSession(s.member, threadSessionId),
          onRevoked: () => resolve(),
          stream: "test",
          intervalMs: 5,
        });
        setTimeout(() => {
          stop();
          reject(new Error("the stream did not close within 2s"));
        }, 2000);
      });
      await closed;
    });
  });
});
