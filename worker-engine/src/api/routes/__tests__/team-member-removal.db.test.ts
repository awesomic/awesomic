/**
 * Removing someone from a team ends their access to its projects, the ones they
 * created and the ones shared with them included, and stops their chats there.
 * Real DB: the access rules are SQL as much as TypeScript.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createProjectAccessMiddleware } from "@/api/middleware/project-access.ts";
import { createTaskStore } from "@/api/task-db.ts";
import { externalPrincipal } from "@/connect/principal.ts";
import { listAuthorizedProjectIds } from "@/connect/services/projects.ts";
import { authorizeTaskAccess, resolveProjectAccess } from "@/projects/collaboration.ts";
import { resolveScheduleTeamId } from "@/scheduler/start-scheduled-turn.ts";
import type { ScheduledRunRow } from "@/scheduling/scheduling-service.ts";
import { createTaskForActor } from "@/tasks/create-task-for-actor.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { createTeamSettingsHandlers } from "../team-settings.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("removing a team member", () => {
  let pool: PgPool;
  const company = randomUUID();
  const creatorPersonal = randomUUID();
  const owner = randomUUID();
  const creator = randomUUID();
  const stayingCreator = randomUUID();
  const sharedMember = randomUUID();
  const creatorProject = randomUUID();
  const ownerProject = randomUUID();
  const stayingProject = randomUUID();
  const personalProject = randomUUID();
  const creatorChat = randomUUID();
  const creatorInboxChat = randomUUID();
  const creatorSession = randomUUID();
  const creatorInboxSession = randomUUID();
  const flakyMember = randomUUID();
  const flakyChat = randomUUID();
  const previewMember = randomUUID();
  const previewChat = randomUUID();
  const flakySession = randomUUID();
  const creatorIdleChat = randomUUID();
  let inboxSchedule: ScheduledRunRow;
  const evicted: Array<{ taskId: string; projectId: string | null }> = [];
  const stoppedPreviews: string[] = [];
  const stoppedBrowsers: string[] = [];

  const ctx = (userId: string, teamId: string | null, teamRole: string | null = "member"): AuthContext => ({
    userId,
    email: `${userId}@test.local`,
    name: "u",
    userRole: "user",
    sessionToken: "tok",
    teamId,
    teamName: "t",
    teamRole,
  });
  const ownerCtx = () => ctx(owner, company, "owner");
  // After removal the person signs in again into their own personal workspace.
  const creatorAfterRemoval = () => ctx(creator, creatorPersonal, "owner");

  const handlers = () =>
    createTeamSettingsHandlers(pool, "public", {
      evictChatSessions: async (input) => {
        evicted.push({ taskId: input.taskId, projectId: input.projectId });
      },
      stopProjectPreview: async (projectId) => {
        stoppedPreviews.push(projectId);
      },
      browser: {
        stopUserBrowser: async (input) => {
          stoppedBrowsers.push(`${input.projectId}:${input.userId}`);
        },
        forgetSite: async () => {},
      },
    });
  const removeMember = (userId: string) =>
    handlers().handleRemoveMember(new Request("http://test/teams/members", { method: "DELETE" }), ownerCtx(), userId);

  async function canReach(projectId: string, c: AuthContext, capability: "view" | "edit"): Promise<boolean> {
    const { withProjectAccess } = createProjectAccessMiddleware(pool);
    try {
      await withProjectAccess(() => projectId, capability)(async () => new Response("ok"))(new Request("http://t"), c);
      return true;
    } catch {
      return false;
    }
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'company', $2), ($3, 'personal', $4)`, [
      company,
      `company-${company}`,
      creatorPersonal,
      `personal-${creator}`,
    ]);
    for (const id of [owner, creator, stayingCreator, sharedMember]) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `rm-${id}@test.local`,
        company,
      ]);
    }
    await pool.query(
      `INSERT INTO memberships (team_id, user_id, role)
       VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($6, $3, 'owner')`,
      [company, owner, creator, stayingCreator, sharedMember, creatorPersonal],
    );
    const mkProject = (id: string, team: string, createdBy: string, visibility: "private" | "team") =>
      pool.query(
        `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
         VALUES ($1, $2, 'p', $3, $4, 'edit', $5)`,
        [id, team, `p-${id}`, visibility, createdBy],
      );
    await mkProject(creatorProject, company, creator, "private");
    await mkProject(ownerProject, company, owner, "private");
    await mkProject(stayingProject, company, stayingCreator, "private");
    await mkProject(personalProject, creatorPersonal, creator, "private");
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      ownerProject,
      sharedMember,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'creator chat', $2, $3, $4), ($5, 'creator inbox chat', $2, $3, NULL)`,
      [creatorChat, company, creator, creatorProject, creatorInboxChat],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', '/tmp/rm-creator', 'running'), ($3, $4, 'claude', '/tmp/rm-inbox', 'running')`,
      [creatorSession, creatorChat, creatorInboxSession, creatorInboxChat],
    );
    // An old, finished chat in another team project: nothing runs there.
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'old chat', $2, $3, $4)`,
      [creatorIdleChat, company, creator, stayingProject],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES (gen_random_uuid(), $1, 'claude', '/tmp/rm-idle', 'idle')`,
      [creatorIdleChat],
    );
    // The creator used the in-app browser in their project.
    await pool.query(`INSERT INTO browser_profiles (project_id, user_id) VALUES ($1, $2)`, [creatorProject, creator]);
    const schedule = await pool.query<{ id: string }>(
      `INSERT INTO scheduled_runs (team_id, project_id, created_by, title, prompt, recurrence)
       VALUES ($1, NULL, $2, 'daily', 'go', '{"kind":"daily","hour":9,"minute":0}') RETURNING id`,
      [company, creator],
    );
    inboxSchedule = {
      id: schedule.rows[0]!.id,
      team_id: company,
      project_id: null,
      created_by: creator,
    } as ScheduledRunRow;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM scheduled_runs WHERE team_id = $1`, [company]);
    await pool.query(`DELETE FROM agent_sessions WHERE task_id = ANY($1::uuid[])`, [
      [creatorChat, creatorInboxChat, creatorIdleChat, flakyChat, previewChat],
    ]);
    await pool.query(`DELETE FROM tasks WHERE created_by = ANY($1::uuid[])`, [
      [owner, creator, stayingCreator, sharedMember, flakyMember, previewMember],
    ]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = ANY($1::uuid[])`, [
      [creatorProject, ownerProject, stayingProject, personalProject],
    ]);
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [[company, creatorPersonal]]);
    await pool.query(`DELETE FROM memberships WHERE team_id = ANY($1::uuid[])`, [[company, creatorPersonal]]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [owner, creator, stayingCreator, sharedMember, flakyMember, previewMember],
    ]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[company, creatorPersonal]]);
  });

  test("while still a member, the creator owns their project even from another current team", async () => {
    expect((await resolveProjectAccess(pool, creatorProject, creatorAfterRemoval()))?.role).toBe("owner");
    expect(
      await authorizeTaskAccess(
        pool,
        { id: null, createdBy: creator, teamId: company, projectId: null },
        creatorAfterRemoval(),
        "edit",
      ),
    ).toBe(true);
    expect(await resolveScheduleTeamId(pool, inboxSchedule)).toBe(company);
  });

  test("removal stops the creator's live chats in the team's projects and inbox, once, and nothing idle", async () => {
    const res = await removeMember(creator);
    expect(res.status).toBe(200);
    // The team-inbox chat has no project but bills the team, so it is stopped too.
    // The idle chat's VM is never woken, and each live chat is stopped once.
    expect(evicted).toEqual(
      [
        { taskId: creatorChat, projectId: creatorProject },
        { taskId: creatorInboxChat, projectId: null },
      ].sort((a, b) => a.taskId.localeCompare(b.taskId)),
    );
    expect(stoppedPreviews).toEqual([creatorProject]);
    expect(stoppedBrowsers).toEqual([`${creatorProject}:${creator}`]);
    const membership = await pool.query(`SELECT 1 FROM memberships WHERE team_id = $1 AND user_id = $2`, [
      company,
      creator,
    ]);
    expect(membership.rows).toHaveLength(0);
  });

  test("the removed creator gets no role in the project they created: no read, write, delete or new chat", async () => {
    const access = await resolveProjectAccess(pool, creatorProject, creatorAfterRemoval());
    // Deleting a project needs the owner role, so "none" also closes delete.
    expect(access?.role).toBe("none");
    expect(await canReach(creatorProject, creatorAfterRemoval(), "view")).toBe(false);
    expect(await canReach(creatorProject, creatorAfterRemoval(), "edit")).toBe(false);
    const chatSeed = { id: null, createdBy: creator, teamId: company, projectId: creatorProject };
    expect(await authorizeTaskAccess(pool, chatSeed, creatorAfterRemoval(), "view")).toBe(false);
    expect(await authorizeTaskAccess(pool, chatSeed, creatorAfterRemoval(), "edit")).toBe(false);
    await expect(
      createTaskForActor(pool, { ctx: creatorAfterRemoval(), projectId: creatorProject, title: "new" }),
    ).rejects.toThrow();
  });

  test("the removed creator also loses their own team-inbox chat, which bills the former team", async () => {
    const inboxSeed = { id: null, createdBy: creator, teamId: company, projectId: null };
    expect(await authorizeTaskAccess(pool, inboxSeed, creatorAfterRemoval(), "view")).toBe(false);
    expect(await authorizeTaskAccess(pool, inboxSeed, creatorAfterRemoval(), "edit")).toBe(false);
  });

  test("the removed creator's former chats leave Recents and the Connect project list", async () => {
    const viewer = { userId: creator, userRole: "user", teamId: creatorPersonal, teamRole: "owner" };
    const rows = await createTaskStore(pool).list({ teamId: creatorPersonal, orCreatedBy: creator, viewer });
    const ids = rows.map((row) => row.id);
    expect(ids).not.toContain(creatorChat);
    expect(ids).not.toContain(creatorInboxChat);
    const principal = externalPrincipal({
      grantId: randomUUID(),
      kind: "personal_key",
      userId: creator,
      teamId: creatorPersonal,
      scopes: new Set(),
      clientLabel: "test",
    });
    const projectIds = await listAuthorizedProjectIds(pool, principal);
    expect(projectIds).not.toContain(creatorProject);
    expect(projectIds).toContain(personalProject);
  });

  test("the removed creator's team-inbox schedule pauses at its next fire instead of running on the team", async () => {
    await expect(resolveScheduleTeamId(pool, inboxSchedule)).rejects.toMatchObject({ statusCode: 403 });
    const status = await pool.query<{ status: string }>(`SELECT status FROM scheduled_runs WHERE id = $1`, [
      inboxSchedule.id,
    ]);
    expect(status.rows[0]?.status).toBe("paused");
  });

  test("the removed person keeps their own personal workspace project", async () => {
    expect((await resolveProjectAccess(pool, personalProject, creatorAfterRemoval()))?.role).toBe("owner");
  });

  test("the team owner keeps owner on the removed person's project, and a creator still in the team keeps theirs", async () => {
    expect((await resolveProjectAccess(pool, creatorProject, ownerCtx()))?.role).toBe("owner");
    expect((await resolveProjectAccess(pool, stayingProject, ctx(stayingCreator, company)))?.role).toBe("owner");
  });

  test("a removed collaborator loses their share, and a leftover share row grants nothing", async () => {
    expect((await resolveProjectAccess(pool, ownerProject, ctx(sharedMember, company)))?.role).toBe("editor");
    expect((await removeMember(sharedMember)).status).toBe(200);
    const shares = await pool.query(`SELECT 1 FROM project_collaborators WHERE user_id = $1`, [sharedMember]);
    expect(shares.rows).toHaveLength(0);

    // Shares left behind by removals before this change still exist in data.
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      ownerProject,
      sharedMember,
    ]);
    expect((await resolveProjectAccess(pool, ownerProject, ctx(sharedMember, null, null)))?.role).toBe("none");
    expect(await canReach(ownerProject, ctx(sharedMember, randomUUID(), "owner"), "view")).toBe(false);
  });

  test("a chat the sweep cannot stop keeps the removal, answers 503 to retry, and the retry stops it", async () => {
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
      flakyMember,
      `rm-${flakyMember}@test.local`,
      company,
    ]);
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      company,
      flakyMember,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'flaky inbox chat', $2, $3, NULL)`,
      [flakyChat, company, flakyMember],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', '/tmp/rm-flaky', 'running')`,
      [flakySession, flakyChat],
    );
    const unreachableVm = createTeamSettingsHandlers(pool, "public", {
      evictChatSessions: async () => {
        throw new Error("vm unreachable");
      },
      stopProjectPreview: async () => undefined,
    });
    // The admin is told the chat still runs and to retry; the removal itself stands.
    await expect(
      unreachableVm.handleRemoveMember(
        new Request("http://test/teams/members", { method: "DELETE" }),
        ownerCtx(),
        flakyMember,
      ),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "MEMBER_CHAT_EVICTION_FAILED",
      message:
        "Removed from the team, but 1 running chat could not be stopped yet. Remove this member again to stop them.",
    });
    const membership = await pool.query(`SELECT 1 FROM memberships WHERE team_id = $1 AND user_id = $2`, [
      company,
      flakyMember,
    ]);
    expect(membership.rows).toHaveLength(0);

    evicted.length = 0;
    expect((await removeMember(flakyMember)).status).toBe(200);
    expect(evicted).toEqual([{ taskId: flakyChat, projectId: null }]);

    // Once nothing of theirs is live in the team, a further retry is not found.
    await pool.query(`UPDATE agent_sessions SET status = 'idle' WHERE id = $1`, [flakySession]);
    await expect(removeMember(flakyMember)).rejects.toMatchObject({ statusCode: 404 });
    await expect(removeMember(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });

  test("a project preview the sweep cannot stop answers 503 too, and the retry stops it", async () => {
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
      previewMember,
      `rm-${previewMember}@test.local`,
      company,
    ]);
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      company,
      previewMember,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'preview chat', $2, $3, $4)`,
      [previewChat, company, previewMember, stayingProject],
    );
    const previewSession = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', '/tmp/rm-preview', 'running')`,
      [previewSession, previewChat],
    );
    const previewStuck = createTeamSettingsHandlers(pool, "public", {
      evictChatSessions: async () => undefined,
      stopProjectPreview: async () => {
        throw new Error("preview vm unreachable");
      },
    });
    await expect(
      previewStuck.handleRemoveMember(
        new Request("http://test/teams/members", { method: "DELETE" }),
        ownerCtx(),
        previewMember,
      ),
    ).rejects.toMatchObject({
      statusCode: 503,
      message:
        "Removed from the team, but 1 project preview could not be stopped yet. Remove this member again to stop them.",
    });

    // The chat itself was stopped, so by the retry it is no longer live; the
    // retry still reaches the project's preview.
    await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [previewSession]);
    stoppedPreviews.length = 0;
    expect((await removeMember(previewMember)).status).toBe(200);
    expect(stoppedPreviews).toEqual([stayingProject]);
  });

  test("removal deletes the person's sign-ins to the team's custom apps and revokes them after commit", async () => {
    const signedInMember = randomUUID();
    const nonce = randomUUID();
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
      signedInMember,
      `rm-${signedInMember}@test.local`,
      company,
    ]);
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      company,
      signedInMember,
    ]);
    const serverId = (
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_servers (slug, display_name, description, category, visibility, source_kind, owner_team_id, created_by, status)
         VALUES ($1, 'Team app', 'OAuth app', 'custom', 'team', 'team_private', $2, $3, 'active') RETURNING id`,
        [`team-app-${nonce}`, company, owner],
      )
    ).rows[0]!.id;
    const versionId = (
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_server_versions (server_id, version_label, protocol_version, transport_kind, endpoint_url, content_digest, validation_status)
         VALUES ($1, 'v1', '2025-03-26', 'streamable_http', 'https://team-app.example.test/mcp', $2, 'passed') RETURNING id`,
        [serverId, nonce],
      )
    ).rows[0]!.id;
    await pool.query("UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1", [serverId, versionId]);
    const installationId = (
      await pool.query<{ id: string }>(
        `INSERT INTO mcp_installations (team_id, server_id, version_id, installed_by, status)
         VALUES ($1, $2, $3, $4, 'configured') RETURNING id`,
        [company, serverId, versionId, owner],
      )
    ).rows[0]!.id;
    const registrationId = randomUUID();
    await pool.query(
      `INSERT INTO mcp_custom_oauth_clients
         (installation_id, registration_id, issuer, authorization_endpoint, token_endpoint, registration_endpoint,
          revocation_endpoint, resource, client_id, redirect_uri)
       VALUES ($1, $2, 'https://auth.example.test', 'https://auth.example.test/authorize', 'https://auth.example.test/token',
               'https://auth.example.test/register', 'https://auth.example.test/revoke', 'https://team-app.example.test/mcp',
               'public-client', 'https://app.example.test/api/apps/connections/callback')`,
      [installationId, registrationId],
    );
    const grantOf = async (userId: string) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO mcp_user_oauth_tokens (installation_id, user_id, registration_id, access_ciphertext, refresh_ciphertext)
           VALUES ($1, $2, $3, 'enc:access', 'enc:refresh') RETURNING id`,
          [installationId, userId, registrationId],
        )
      ).rows[0]!.id;
    const departingGrant = await grantOf(signedInMember);
    const ownerGrant = await grantOf(owner);
    const revoked: Array<{ id: string; user_id: string; revocation_endpoint: string | null }> = [];
    const committedBeforeRevoke: boolean[] = [];
    const handlersWithRevoke = createTeamSettingsHandlers(pool, "public", {
      evictChatSessions: async () => {},
      stopProjectPreview: async () => {},
      revokeCustomMcpGrants: async (grants) => {
        // Only a committed removal reaches the provider: the row must already be gone here.
        const row = await pool.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE id = $1", [grants[0]!.id]);
        committedBeforeRevoke.push(row.rowCount === 0);
        revoked.push(...grants);
      },
    });

    const response = await handlersWithRevoke.handleRemoveMember(
      new Request("http://test/teams/members", { method: "DELETE" }),
      ownerCtx(),
      signedInMember,
    );
    expect(response.status).toBe(200);
    await Bun.sleep(20);
    expect((await pool.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE id = $1", [departingGrant])).rowCount).toBe(0);
    // A teammate who stays keeps their own sign-in.
    expect((await pool.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE id = $1", [ownerGrant])).rowCount).toBe(1);
    expect(revoked.map((grant) => [grant.id, grant.user_id, grant.revocation_endpoint])).toEqual([
      [departingGrant, signedInMember, "https://auth.example.test/revoke"],
    ]);
    expect(committedBeforeRevoke).toEqual([true]);

    await pool.query("DELETE FROM mcp_servers WHERE id = $1", [serverId]);
    await pool.query("DELETE FROM users WHERE id = $1", [signedInMember]);
  });
});
