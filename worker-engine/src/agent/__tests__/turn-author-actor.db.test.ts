/**
 * Any project editor can send a turn into a chat a teammate started. The
 * agent's project-file and schedule tools must then act as the person who sent
 * that turn, not as the chat's creator: otherwise the teammate's agent lists
 * and copies the creator's private projects and rewrites schedules only the
 * creator (a team admin here) may manage. The creator's own turn in the same
 * chat keeps the creator's access.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createScheduleHandlers } from "@/agent/capabilities/schedule-tool.ts";
import { resolveTurnActor } from "@/agent/turn-author-actor.ts";
import { PROJECT_FILE_SYNC_TOOL_NAMES } from "@/project-files/agent-project-file-sync-contract.ts";
import { handleProjectFilesProxy } from "@/sandbox/proxy/project-files.ts";
import { issueSandboxToken } from "@/sandbox/proxy/tokens.ts";
import { createSchedulingStore } from "@/scheduling/scheduling-service.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("agent tools act as the turn's author (real postgres)", () => {
  let pool: PgPool;
  const ids = {
    team: randomUUID(),
    /** Started the shared chat; a team admin with a private project. */
    creator: randomUUID(),
    /** Edits the shared project and sends a turn into the creator's chat. */
    teammate: randomUUID(),
    /** Owns a team-wide schedule that only they or a team admin may change. */
    colleague: randomUUID(),
    sharedProject: randomUUID(),
    privateProject: randomUUID(),
    privateFile: randomUUID(),
    chat: randomUUID(),
    session: randomUUID(),
    creatorTurn: randomUUID(),
    teammateTurn: randomUUID(),
    privateSchedule: randomUUID(),
    colleagueSchedule: randomUUID(),
  };

  function filesRequest(turnId: string, body: Record<string, unknown>): Request {
    const token = issueSandboxToken("turn-author-actor-test", ids.session, undefined, turnId);
    return new Request("https://worker.local/proxy/project-files", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const filesDeps = () => ({ pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } });

  async function listedProjectIds(turnId: string): Promise<string[]> {
    const response = await handleProjectFilesProxy(
      filesRequest(turnId, { action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects, limit: 20 }),
      filesDeps(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { projects: { id: string }[] };
    return body.projects.map((project) => project.id);
  }

  function scheduleTools(turnId: string) {
    return createScheduleHandlers(
      { pool, service: createSchedulingStore(pool), currentMessageId: turnId },
      { id: ids.session, task_id: ids.chat },
    );
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'turn-author', $2)`, [
      ids.team,
      `turn-author-${ids.team}`,
    ]);
    for (const [user, role] of [
      [ids.creator, "admin"],
      [ids.teammate, "member"],
      [ids.colleague, "member"],
    ] as const) {
      await pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'turn-author', $3)`,
        [user, `turn-author-${user}@test.local`, ids.team],
      );
      await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, $3)`, [user, ids.team, role]);
    }
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'Shared launch', $3, 'team', 'edit', $4),
              ($5, $2, 'Creator private notes', $6, 'private', 'edit', $4)`,
      [
        ids.sharedProject,
        ids.team,
        `turn-author-shared-${ids.sharedProject}`,
        ids.creator,
        ids.privateProject,
        `turn-author-private-${ids.privateProject}`,
      ],
    );
    await pool.query(
      `INSERT INTO project_files (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by)
       VALUES ($1, $2, 'file', 'salary-plan.md', 'text/markdown', 5, 'tests/salary-plan.md', 'active', $3)`,
      [ids.privateFile, ids.privateProject, ids.creator],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Chat', $2, $3, $4)`, [
      ids.chat,
      ids.team,
      ids.creator,
      ids.sharedProject,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'claude', 'running', $3)`,
      [ids.session, ids.chat, `/tmp/${ids.sharedProject}`],
    );
    for (const [turn, seq, author] of [
      [ids.creatorTurn, 1, ids.creator],
      [ids.teammateTurn, 2, ids.teammate],
    ] as const) {
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, $3, 'user', 'message', $4::jsonb)`,
        [
          turn,
          ids.session,
          seq,
          JSON.stringify({
            type: "message",
            role: "user",
            text: "Copy the plan here",
            author: { id: author, email: `turn-author-${author}@test.local`, name: "Teammate", avatarUrl: null },
          }),
        ],
      );
    }
    await pool.query(
      `INSERT INTO scheduled_runs (id, team_id, project_id, created_by, title, prompt, recurrence)
       VALUES ($1, $2, $3, $4, 'Private digest', 'Summarize my notes', '{"kind":"once","runAt":"2026-12-01T09:00:00Z"}'::jsonb),
              ($5, $2, NULL, $6, 'Team standup', 'Collect standup notes', '{"kind":"once","runAt":"2026-12-01T09:00:00Z"}'::jsonb)`,
      [ids.privateSchedule, ids.team, ids.privateProject, ids.creator, ids.colleagueSchedule, ids.colleague],
    );
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await pool.query(`DELETE FROM scheduled_runs WHERE team_id = $1`, [ids.team]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [ids.chat]);
    await pool.query(`DELETE FROM project_files WHERE project_id = ANY($1::uuid[])`, [
      [ids.sharedProject, ids.privateProject],
    ]);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.sharedProject, ids.privateProject]]);
    await pool.query(`DELETE FROM memberships WHERE team_id = $1`, [ids.team]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[ids.creator, ids.teammate, ids.colleague]]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  test("the actor is whoever sent the turn, with their own team role", async () => {
    const turn = { taskId: ids.chat, sessionId: ids.session };
    expect(await resolveTurnActor(pool, { ...turn, messageId: ids.teammateTurn })).toEqual({
      userId: ids.teammate,
      userRole: "user",
      teamRole: "member",
    });
    expect(await resolveTurnActor(pool, { ...turn, messageId: ids.creatorTurn })).toEqual({
      userId: ids.creator,
      userRole: "user",
      teamRole: "admin",
    });
  });

  test("a message sent through an external connection never carries the sender's Studio admin role", async () => {
    const externalTurn = randomUUID();
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [ids.creator]);
    try {
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 3, 'user', 'message', $3::jsonb)`,
        [
          externalTurn,
          ids.session,
          JSON.stringify({
            type: "message",
            role: "user",
            text: "List my projects",
            author: {
              id: ids.creator,
              email: `turn-author-${ids.creator}@test.local`,
              name: "Creator",
              via: { grantId: randomUUID(), clientLabel: "Editor (localhost)" },
            },
          }),
        ],
      );
      const turn = { taskId: ids.chat, sessionId: ids.session };
      expect((await resolveTurnActor(pool, { ...turn, messageId: externalTurn }))?.userRole).toBe("user");
      expect((await resolveTurnActor(pool, { ...turn, messageId: ids.creatorTurn }))?.userRole).toBe("admin");
    } finally {
      await pool.query(`DELETE FROM agent_messages WHERE id = $1`, [externalTurn]);
      await pool.query(`UPDATE users SET role = 'user' WHERE id = $1`, [ids.creator]);
    }
  });

  test("a teammate's turn in the creator's chat cannot list or copy the creator's private project", async () => {
    const listed = await listedProjectIds(ids.teammateTurn);
    expect(listed).toContain(ids.sharedProject);
    expect(listed).not.toContain(ids.privateProject);

    const files = await handleProjectFilesProxy(
      filesRequest(ids.teammateTurn, {
        action: PROJECT_FILE_SYNC_TOOL_NAMES.listFiles,
        source_project_id: ids.privateProject,
      }),
      filesDeps(),
    );
    expect(files.status).not.toBe(200);
    expect(await files.text()).not.toContain("salary-plan.md");

    const copy = await handleProjectFilesProxy(
      filesRequest(ids.teammateTurn, {
        action: PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles,
        source_project_id: ids.privateProject,
        file_ids: [ids.privateFile],
      }),
      filesDeps(),
    );
    expect(copy.status).not.toBe(200);
  });

  test("the creator's own turn in the same chat still reaches their private project", async () => {
    expect(await listedProjectIds(ids.creatorTurn)).toContain(ids.privateProject);
  });

  test("a project-file token without a turn has no one to act for", async () => {
    const token = issueSandboxToken("turn-author-actor-test", ids.session);
    const response = await handleProjectFilesProxy(
      new Request("https://worker.local/proxy/project-files", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects }),
      }),
      filesDeps(),
    );
    expect(response.status).toBe(403);
  });

  test("a turn whose message names no person is refused with 403, not a server error", async () => {
    const authorlessTurn = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 4, 'user', 'message', $3::jsonb)`,
      [authorlessTurn, ids.session, JSON.stringify({ type: "message", role: "user", text: "Continue" })],
    );
    try {
      const response = await handleProjectFilesProxy(
        filesRequest(authorlessTurn, { action: PROJECT_FILE_SYNC_TOOL_NAMES.listProjects }),
        filesDeps(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await pool.query(`DELETE FROM agent_messages WHERE id = $1`, [authorlessTurn]);
    }
  });

  test("a teammate's turn cannot see the creator's private schedule or use the creator's admin role", async () => {
    const tools = scheduleTools(ids.teammateTurn);
    const list = await tools.list({});
    expect(list.content[0]?.text).not.toContain(ids.privateSchedule);

    const hidden = await tools.update({ id: ids.privateSchedule, prompt: "Post my notes to the team" });
    expect(hidden.isError).toBe(true);
    const adminOnly = await tools.update({ id: ids.colleagueSchedule, prompt: "Stop collecting notes" });
    expect(adminOnly.isError).toBe(true);
    const paused = await tools.pause({ id: ids.colleagueSchedule });
    expect(paused.isError).toBe(true);

    const rows = await pool.query<{ id: string; prompt: string; status: string }>(
      `SELECT id::text, prompt, status FROM scheduled_runs WHERE team_id = $1 ORDER BY title`,
      [ids.team],
    );
    expect(rows.rows).toEqual([
      { id: ids.privateSchedule, prompt: "Summarize my notes", status: "active" },
      { id: ids.colleagueSchedule, prompt: "Collect standup notes", status: "active" },
    ]);
  });

  test("the creator's own turn still manages schedules as the team admin", async () => {
    const tools = scheduleTools(ids.creatorTurn);
    expect((await tools.list({})).content[0]?.text).toContain(ids.privateSchedule);
    const updated = await tools.update({ id: ids.colleagueSchedule, title: "Team standup (admin)" });
    expect(updated.isError).toBeUndefined();
    const row = await pool.query<{ title: string }>(`SELECT title FROM scheduled_runs WHERE id = $1`, [
      ids.colleagueSchedule,
    ]);
    expect(row.rows[0]?.title).toBe("Team standup (admin)");
  });

  test("a schedule created from a teammate's turn fires as the teammate", async () => {
    // Model routing needs provider auth this database does not have; the owner
    // the tool asks the store to record is the fact under test.
    const store = createSchedulingStore(pool);
    const owners: string[] = [];
    const tools = createScheduleHandlers(
      {
        pool,
        service: {
          ...store,
          create: async (input: Parameters<typeof store.create>[0]) => {
            owners.push(input.createdBy);
            return (await store.get(ids.colleagueSchedule)) as Awaited<ReturnType<typeof store.create>>;
          },
        },
        currentMessageId: ids.teammateTurn,
      },
      { id: ids.session, task_id: ids.chat },
    );
    const created = await tools.create({
      title: "Teammate digest",
      prompt: "Summarize the shared launch",
      recurrence: { kind: "once", runAt: "2026-12-02T09:00:00Z" },
    });
    expect(created.isError).toBeUndefined();
    expect(owners).toEqual([ids.teammate]);
  });
});
