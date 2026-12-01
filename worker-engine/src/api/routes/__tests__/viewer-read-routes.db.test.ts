/**
 * A project viewer opens a teammate's chat: every panel that only reads the chat
 * (comments, pending questions, checkpoints, imports, file usage, artifacts, preview
 * status, Trends model detection) still loads and the viewer still leaves their
 * own comments, while each action that changes the chat itself is refused. A
 * teammate not invited to a private project reads nothing.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAgentArtifactDiscoveryHandler } from "../agent-artifact-discovery.ts";
import { createAgentCheckpointHandler } from "../agent-checkpoint.ts";
import { createAgentCommentsHandler } from "../agent-comments.ts";
import { createAgentDevServerHandler } from "../agent-dev-server.ts";
import { createAgentFileUsageHandler } from "../agent-file-usage.ts";
import { createAgentQuestionHandler } from "../agent-question.ts";
import { createGalleryDetectHandler } from "../gallery-detect.ts";
import { createImportsHandlers } from "../imports.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("a project viewer reads a teammate's chat but cannot change it", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const ownerId = randomUUID();
  const viewerId = randomUUID();
  const outsiderId = randomUUID();
  const teamProjectId = randomUUID();
  const privateProjectId = randomUUID();
  const teamChatId = randomUUID();
  const privateChatId = randomUUID();
  const teamSessionId = randomUUID();
  const privateSessionId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Northwind Studio', $2)`, [
      teamId,
      `viewer-read-${teamId}`,
    ]);
    for (const userId of [ownerId, viewerId, outsiderId]) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        userId,
        `viewer-read-${userId}@test.local`,
        teamId,
      ]);
    }
    // Everyone on the team may view the brand project; only the owner may edit it.
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $3, 'Brand refresh', $4, 'team', 'view', $6),
              ($2, $3, 'Launch site', $5, 'private', 'edit', $6)`,
      [teamProjectId, privateProjectId, teamId, `brand-${teamProjectId}`, `launch-${privateProjectId}`, ownerId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'Logo options', $3, $4, $5), ($2, 'Pricing page', $3, $4, $6)`,
      [teamChatId, privateChatId, teamId, ownerId, teamProjectId, privateProjectId],
    );
    // Private (task-mode) workspaces named after their task; nothing exists on disk.
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path)
       VALUES ($1, $2, 'claude', $3), ($4, $5, 'claude', $6)`,
      [
        teamSessionId,
        teamChatId,
        `/workspace/viewer-read/${teamChatId}`,
        privateSessionId,
        privateChatId,
        `/workspace/viewer-read/${privateChatId}`,
      ],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[teamChatId, privateChatId]]);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[teamProjectId, privateProjectId]]);
    await pool.query(`DELETE FROM users WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  function ctx(userId: string): AuthContext {
    return {
      userId,
      email: "viewer-read@test.local",
      name: "viewer read",
      userRole: "user",
      sessionToken: "token",
      teamId,
      teamName: "Northwind Studio",
      teamRole: "member",
    };
  }

  const refused = { statusCode: 403 };

  test("pending agent questions: viewer lists them, cannot answer", async () => {
    const handler = createAgentQuestionHandler(
      pool,
      createAgentSessionStore(pool),
      {} as never,
      { enqueueAgentTurn: async () => undefined } as never,
    );
    const listed = await handler.list(new Request("http://x"), teamSessionId, ctx(viewerId));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ items: [] });
    await expect(
      handler.answer(
        new Request("http://x", { method: "POST", body: JSON.stringify({ selected_option_ids: ["yes"] }) }),
        teamSessionId,
        randomUUID(),
        ctx(viewerId),
      ),
    ).rejects.toMatchObject(refused);
    await expect(handler.list(new Request("http://x"), privateSessionId, ctx(outsiderId))).rejects.toMatchObject(
      refused,
    );
  });

  test("comments: viewer reads, leaves and resolves their own; an uninvited teammate reads none", async () => {
    const comments = createAgentCommentsHandler(pool);
    const call = (path: string, userId: string, method = "GET", body?: unknown) =>
      comments.handle(
        new Request(`http://x${path}`, {
          method,
          ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
        }),
        ctx(userId),
      );
    const posted = await call(`/agent/tasks/${teamChatId}/comments`, viewerId, "POST", { text: "Logo feels heavy" });
    expect(posted.status).toBe(201);
    const { id } = (await posted.json()) as { id: string };
    const listed = await call(`/agent/tasks/${teamChatId}/comments`, viewerId);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as Array<{ id: string }>).map((c) => c.id)).toEqual([id]);
    const resolved = await call(`/agent/tasks/${teamChatId}/comments/bulk`, viewerId, "POST", {
      action: "resolve",
      ids: [id],
    });
    expect(await resolved.json()).toEqual({ action: "resolve", affected: 1 });
    await expect(call(`/agent/tasks/${privateChatId}/comments`, outsiderId)).rejects.toMatchObject(refused);
    await expect(
      call(`/agent/tasks/${privateChatId}/comments`, outsiderId, "POST", { text: "Not my project" }),
    ).rejects.toMatchObject(refused);
  });

  test("checkpoints: viewer lists them, cannot create or restore one", async () => {
    const handler = createAgentCheckpointHandler(pool, createAgentSessionStore(pool));
    const listed = await handler.list(new Request("http://x"), teamSessionId, ctx(viewerId));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ items: [] });
    await expect(
      handler.create(new Request("http://x", { method: "POST" }), teamSessionId, ctx(viewerId)),
    ).rejects.toMatchObject(refused);
    await expect(
      handler.restore(new Request("http://x", { method: "POST" }), teamSessionId, randomUUID(), ctx(viewerId)),
    ).rejects.toMatchObject(refused);
    await expect(handler.list(new Request("http://x"), privateSessionId, ctx(outsiderId))).rejects.toMatchObject(
      refused,
    );
  });

  test("imports: viewer lists them, cannot add one", async () => {
    const handlers = createImportsHandlers(pool);
    const listed = await handlers.listImports(new Request(`http://x/imports?task_id=${teamChatId}`), ctx(viewerId));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ imports: [] });
    await expect(
      handlers.createImport(
        new Request("http://x/imports", {
          method: "POST",
          body: JSON.stringify({ task_id: teamChatId, type: "figma", label: "Brand kit", payload: {} }),
        }),
        ctx(viewerId),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      handlers.listImports(new Request(`http://x/imports?task_id=${privateChatId}`), ctx(outsiderId)),
    ).rejects.toMatchObject(refused);
  });

  test("file usage: viewer reads it, an uninvited teammate does not", async () => {
    const handler = createAgentFileUsageHandler(pool);
    const read = await handler(new Request(`http://x/agent/tasks/${teamChatId}/file-usage`), ctx(viewerId));
    expect(read.status).toBe(200);
    await expect(
      handler(new Request(`http://x/agent/tasks/${privateChatId}/file-usage`), ctx(outsiderId)),
    ).rejects.toMatchObject(refused);
  });

  test("artifacts: viewer reads them, an uninvited teammate does not", async () => {
    const handler = createAgentArtifactDiscoveryHandler(pool, createAgentSessionStore(pool));
    const read = await handler(new Request("http://x"), teamSessionId, ctx(viewerId));
    expect(read.status).toBe(200);
    await expect(handler(new Request("http://x"), privateSessionId, ctx(outsiderId))).rejects.toMatchObject(refused);
  });

  test("preview: viewer reads its status, cannot start, stop or reconfigure it", async () => {
    const stopped = {
      sessionId: teamSessionId,
      state: "stopped",
      config: {
        installCommand: null,
        setupCommands: [],
        devCommand: "bun run dev",
        services: [],
        verifyCommands: [],
        port: 5123,
        host: "127.0.0.1",
        healthPath: "/",
        previewPath: "/",
        url: "http://127.0.0.1:5123/",
      },
      command: null,
      installCommand: null,
      devServerProcessId: null,
      phaseResults: [],
      cwdPath: `/workspace/viewer-read/${teamChatId}`,
      url: null,
      startedAt: null,
      exitedAt: null,
      exitCode: null,
      signalCode: null,
      logs: [],
    };
    const changes: string[] = [];
    const manager = {
      status: async () => stopped,
      start: async () => {
        changes.push("start");
        return stopped;
      },
      stop: async () => {
        changes.push("stop");
        return stopped;
      },
      stopAll: () => {},
    };
    const route = createAgentDevServerHandler(pool, createAgentSessionStore(pool), manager as never);
    const status = await route(new Request(`http://x/agent/sessions/${teamSessionId}/dev-server`), ctx(viewerId));
    expect(status.status).toBe(200);
    for (const [action, method] of [
      ["start", "POST"],
      ["stop", "POST"],
      ["config", "PUT"],
    ] as const) {
      await expect(
        route(
          new Request(`http://x/agent/sessions/${teamSessionId}/dev-server/${action}`, {
            method,
            body: JSON.stringify({ dev_command: "bun run dev" }),
          }),
          ctx(viewerId),
        ),
      ).rejects.toMatchObject(refused);
    }
    expect(changes).toEqual([]);
    await expect(
      route(new Request(`http://x/agent/sessions/${privateSessionId}/dev-server`), ctx(outsiderId)),
    ).rejects.toMatchObject(refused);
  });

  test("Trends model detection: a viewer's chat link is read, an uninvited teammate's is not", async () => {
    const detect = createGalleryDetectHandler(pool);
    const ask = (taskId: string, userId: string) =>
      detect(
        new Request("http://x/trends/detect", {
          method: "POST",
          body: JSON.stringify({ url: `https://studio.example.test/tasks/${taskId}` }),
        }),
        ctx(userId),
      ).then((res) => res.json() as Promise<{ models: string[] }>);
    expect((await ask(teamChatId, viewerId)).models).toEqual(["claude-code"]);
    expect((await ask(privateChatId, outsiderId)).models).toEqual([]);
  });
});
