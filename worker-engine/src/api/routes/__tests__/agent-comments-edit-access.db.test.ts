/**
 * Comment Send-to-AI needs edit access to the chat; leaving and reading plain
 * comments needs only view access. Runs against real PostgreSQL project roles.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionTurnClaimToken, createAgentSessionStore } from "@/agent/session.ts";
import { startCommentAgentTurn } from "@/api/lib/comment-turn-start.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import {
  createAgentCommentSendAsMessageHandler,
  createAgentCommentsBatchSendHandler,
  createAgentCommentsHandler,
} from "../agent-comments.ts";

const DB_AVAILABLE = await isDbReachable();

function req(path: string, method = "GET", body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

function fakeQueue() {
  const calls: Array<{ sessionId: string; taskId: string; messageId: string; actorUserId?: string }> = [];
  return {
    enqueueAgentTurn: async (input: { sessionId: string; taskId: string; messageId: string; actorUserId?: string }) => {
      calls.push(input);
    },
    calls,
  };
}

function fakeTurnStore() {
  let seq = 0;
  return {
    latestSeq: async () => seq,
    appendMessage: async () => {
      seq += 1;
    },
    setStatus: async () => {},
  } as unknown as ReturnType<typeof createAgentSessionStore>;
}

function claimToken(taskId: string): AgentSessionTurnClaimToken {
  return {
    taskId,
    sessionId: "session-1",
    claimNonce: "agent-comment-claim-nonce",
    turnId: "claimed-turn",
    priorTaskStatus: "draft",
    priorSessionStatus: null,
  };
}

describe.skipIf(!DB_AVAILABLE)("comment Send-to-AI on a view-only project", () => {
  let pool: PgPool;
  let artifactsRoot: string;
  // Route admission reads only the presence of a Studio credential; the editor
  // case needs one to get past admission to the claim.
  let priorAnthropicKey: string | undefined;
  const teamId = randomUUID();
  const ownerId = randomUUID();
  const viewerId = randomUUID();
  const editorId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const commentId = randomUUID();
  const member = (userId: string): AuthContext => ({
    userId,
    email: `${userId}@test.local`,
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId,
    teamName: "T",
    teamRole: "member",
  });

  beforeAll(async () => {
    priorAnthropicKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-key";
    pool = await getTestPool();
    artifactsRoot = await mkdtemp(join(tmpdir(), "somic-comment-viewer-"));
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'comment viewer', $2)`, [
      teamId,
      `comment-viewer-${teamId}`,
    ]);
    for (const id of [ownerId, viewerId, editorId]) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `comment-viewer-${id}@test.local`,
        teamId,
      ]);
    }
    // Team-visible, view by default: every teammate is a viewer unless granted more.
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'view only', $3, 'team', 'view', $4)`,
      [projectId, teamId, `view-only-${projectId}`, ownerId],
    );
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      projectId,
      editorId,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id, agent_provider)
       VALUES ($1, 'view only', $2, $3, $4, 'claude')`,
      [taskId, teamId, ownerId, projectId],
    );
    await pool.query(
      `INSERT INTO agent_task_comments (id, task_id, text, x, y, target_path, viewport)
       VALUES ($1, $2, 'make the headline sharper', 10, 20, 'index.html', 'desktop')`,
      [commentId, taskId],
    );
  });

  afterAll(async () => {
    if (priorAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = priorAnthropicKey;
    await pool.query(`DELETE FROM tasks WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await rm(artifactsRoot, { recursive: true, force: true });
  });

  async function turnState() {
    const { rows } = await pool.query<{ sessions: string; comment_status: string }>(
      `SELECT (SELECT COUNT(*)::text FROM agent_sessions WHERE task_id = $1) AS sessions,
              (SELECT status FROM agent_task_comments WHERE id = $2) AS comment_status`,
      [taskId, commentId],
    );
    return rows[0];
  }

  function sendHandlers(claims: string[]) {
    const queue = fakeQueue();
    const options = {
      artifactsRoot,
      claimSession: (async () => {
        claims.push("claim");
        return {
          alreadyRunning: false,
          session: { id: "session-1", cwd_path: join(artifactsRoot, taskId), provider: "claude" },
          releaseToken: claimToken(taskId),
        };
      }) as never,
      seedWorkspace: (async () => ({ cwdPath: join(artifactsRoot, taskId), seededFiles: [], provenance: [] })) as never,
    };
    const store = fakeTurnStore();
    const bus = { publish() {} } as never;
    return {
      queue,
      single: createAgentCommentSendAsMessageHandler(pool, store, queue, bus, options),
      batch: createAgentCommentsBatchSendHandler(pool, store, queue, bus, options),
    };
  }

  test("a viewer cannot start a turn through single or batch Send-to-AI", async () => {
    const claims: string[] = [];
    const { queue, single, batch } = sendHandlers(claims);
    const viewer = member(viewerId);

    await expect(
      single(req(`/agent/comments/${commentId}/send-as-message`, "POST"), commentId, viewer),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    await expect(
      batch(
        req(`/agent/tasks/${taskId}/comments/send-to-ai`, "POST", {
          comment_ids: [commentId],
          message: "rewrite every file in this project",
        }),
        taskId,
        viewer,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    expect(claims).toEqual([]);
    expect(queue.calls).toEqual([]);
    expect(await turnState()).toEqual({ sessions: "0", comment_status: "open" });
  });

  test("the turn-start boundary refuses a viewer even when a caller skips the route guard", async () => {
    const claims: string[] = [];
    await expect(
      startCommentAgentTurn(pool, { publish() {} } as never, {
        actor: member(viewerId),
        taskId,
        turnId: randomUUID(),
        teamId,
        projectId,
        requestedProvider: "claude",
        prompt: "please fix the header",
        artifactsRoot,
        claimSession: (async () => {
          claims.push("claim");
          throw new Error("claim must not run");
        }) as never,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(claims).toEqual([]);
  });

  test("a viewer can still leave, read and resolve their own feedback comments", async () => {
    const handler = createAgentCommentsHandler(pool);
    const viewer = member(viewerId);

    const created = await handler.handle(
      req(`/agent/tasks/${taskId}/comments`, "POST", { text: "the hero feels cramped", x: 1, y: 2 }),
      viewer,
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const listed = await handler.handle(req(`/agent/tasks/${taskId}/comments`), viewer);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as Array<{ text: string }>).map((c) => c.text)).toContain("the hero feels cramped");
    const resolved = await handler.handle(
      req(`/agent/tasks/${taskId}/comments/bulk`, "POST", { action: "resolve", ids: [id] }),
      viewer,
    );
    expect(await resolved.json()).toEqual({ action: "resolve", affected: 1 });
  });

  test("a project editor still sends comments to the agent", async () => {
    const claims: string[] = [];
    const { queue, batch } = sendHandlers(claims);

    const res = await batch(
      req(`/agent/tasks/${taskId}/comments/send-to-ai`, "POST", { comment_ids: [commentId] }),
      taskId,
      member(editorId),
    );

    expect(res.status).toBe(202);
    expect(claims).toEqual(["claim"]);
    expect(queue.calls).toHaveLength(1);
    expect(queue.calls[0]).toMatchObject({ taskId, actorUserId: editorId });
  });
});
