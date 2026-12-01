import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { type ChatEventBus, createChatEventBus } from "@/agent/chat-event-bus.ts";
import { type AgentSessionStore, type AgentSessionTurnClaimToken, createAgentSessionStore } from "@/agent/session.ts";
import type { SeedWorkspaceFromTaskOptions } from "@/agent/workspace-seed.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import type { AgentEventEnvelope, AgentProviderId } from "../../../shared/types/events.ts";
import type { AgentMessageQueue } from "../agent-message.ts";
import { createCommentSendAsMessageHandler } from "../comments-send-as-message.ts";

const ORIGINAL_PROVIDER_KEYS = ["ANTHROPIC_API_KEY", "CODEX_API_KEY"] as const;
const originalProviderEnv = Object.fromEntries(ORIGINAL_PROVIDER_KEYS.map((key) => [key, process.env[key]]));
for (const key of ORIGINAL_PROVIDER_KEYS) process.env[key] ??= "test-provider-key";
afterAll(() => {
  for (const key of ORIGINAL_PROVIDER_KEYS) {
    const value = originalProviderEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const DB_AVAILABLE = await isDbReachable();
const COMMENT_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";

function claimToken(): AgentSessionTurnClaimToken {
  return {
    taskId: TASK_ID,
    sessionId: SESSION_ID,
    claimNonce: "legacy-comment-claim-nonce",
    turnId: "claimed-turn",
    priorTaskStatus: "draft",
    priorSessionStatus: null,
  };
}

const ADMIN: AuthContext = {
  userId: "55555555-5555-4555-8555-555555555555",
  email: "admin@example.com",
  name: "Admin",
  userRole: "admin",
  sessionToken: "token",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function fakePool(): PgPool {
  return {
    query: async (sql: string) =>
      sql.includes("FROM project_runtime_target")
        ? { rows: [{ target: "vercel" }] }
        : sql.includes("LEFT JOIN projects p ON p.id = t.project_id")
          ? { rows: [{ project_id: null, workspace_model_enabled: false }] }
          : {
              rows: [
                {
                  id: COMMENT_ID,
                  run_id: RUN_ID,
                  task_id: TASK_ID,
                  text: "tighten hero",
                  x: 10,
                  y: 20,
                  viewport: "desktop",
                  target_artifact_phase: "ui_design",
                  page_slug: "index",
                  agent_provider: "claude",
                  team_id: "team-1",
                },
              ],
            },
  } as unknown as PgPool;
}

function fakeStore(messages: AgentEventEnvelope[] = []): AgentSessionStore {
  let seq = 0;
  return {
    latestSeq: async () => seq,
    appendMessage: async (message: AgentEventEnvelope) => {
      messages.push(message);
      seq += 1;
    },
  } as unknown as AgentSessionStore;
}

function fakeQueue() {
  const calls: unknown[] = [];
  return {
    calls,
    enqueueAgentTurn: async (input: unknown) => {
      calls.push(input);
    },
  };
}

function request(): Request {
  return new Request(`http://localhost/comments/${COMMENT_ID}/send-as-message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

describe("createCommentSendAsMessageHandler seed boundary", () => {
  test("claims the deterministic workspace before seeding and enqueues only afterward", async () => {
    const order: string[] = [];
    const messages: AgentEventEnvelope[] = [];
    const queue = fakeQueue();
    const enqueue = queue.enqueueAgentTurn.bind(queue);
    queue.enqueueAgentTurn = async (input) => {
      order.push("enqueue");
      await enqueue(input);
    };
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(messages),
      queue as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        artifactsRoot: "/tmp/legacy-comment-seed",
        claimSession: (async (
          _pool: PgPool,
          input: {
            taskId: string;
            provider: AgentProviderId;
            cwdPath: string;
            artifactsRoot?: string;
            requestedModel?: string | null;
          },
        ) => {
          order.push("claim");
          expect(input.cwdPath).toBe(`/tmp/legacy-comment-seed/${TASK_ID}`);
          expect(input.artifactsRoot).toBe("/tmp/legacy-comment-seed");
          return {
            alreadyRunning: false,
            session: { id: SESSION_ID, cwd_path: `/tmp/legacy-comment-seed/${TASK_ID}` },
            releaseToken: claimToken(),
            expiredCompactionEvent: null,
          };
        }) as never,
        seedWorkspace: (async (_pool: PgPool, input: SeedWorkspaceFromTaskOptions) => {
          order.push("seed");
          expect(input.sessionId).toBe(SESSION_ID);
          expect(input.cwdPath).toBe(`/tmp/legacy-comment-seed/${TASK_ID}`);
          return {
            cwdPath: `/tmp/legacy-comment-seed/${TASK_ID}`,
            seededFiles: [],
            provenance: [],
          };
        }) as never,
      },
    );

    const response = await handler(request(), COMMENT_ID, ADMIN);
    expect(response.status).toBe(202);
    expect(order).toEqual(["claim", "seed", "enqueue"]);
    expect(queue.calls).toHaveLength(1);
    // No billing service authorized media here, so the recorded context is the
    // admitted route and nothing else — the media authority is not invented.
    expect(messages.at(-1)?.content).toMatchObject({
      executionContext: { provider: "claude", requestedProvider: "claude" },
    });
    expect(messages.at(-1)?.content as unknown as Record<string, unknown>).not.toHaveProperty(
      "executionContext.studioMediaPolicy",
    );
  });

  test("legacy comment send persists quota-backed media authority only in the accepted message", async () => {
    const messages: AgentEventEnvelope[] = [];
    const queue = fakeQueue();
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(messages),
      queue as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        billingService: {
          checkQuota: async () => ({
            allowed: true,
            used: 0,
            limit: 10,
            effectiveLimit: 10,
            creditBalance: 10,
            plan: "team",
            teamUsed: 0,
            userCap: null,
            unlimitedBudget: false,
            remainingUsd: 10,
          }),
        },
        claimSession: (async () => ({
          alreadyRunning: false,
          session: { id: SESSION_ID, cwd_path: `/tmp/legacy-comment-seed/${TASK_ID}` },
          releaseToken: claimToken(),
          expiredCompactionEvent: null,
        })) as never,
        seedWorkspace: (async () => ({
          cwdPath: `/tmp/legacy-comment-seed/${TASK_ID}`,
          seededFiles: [],
          provenance: [],
        })) as never,
      },
    );

    await handler(request(), COMMENT_ID, ADMIN);

    expect(messages.at(-1)?.content).toMatchObject({
      executionContext: { provider: "claude", studioMediaPolicy: { kind: "standard" } },
    });
    expect(queue.calls[0]).not.toHaveProperty("studioMediaPolicy");
    expect(queue.calls[0]).toMatchObject({ actorUserId: ADMIN.userId });
  });

  test("legacy comment send stores the authenticated sender as message author", async () => {
    const messages: AgentEventEnvelope[] = [];
    const sender: AuthContext = { ...ADMIN, avatarUrl: "https://cdn.example.com/admin.png" };
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(messages),
      fakeQueue() as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        claimSession: (async () => ({
          alreadyRunning: false,
          session: { id: SESSION_ID, cwd_path: `/tmp/legacy-comment-author/${TASK_ID}` },
          releaseToken: claimToken(),
          expiredCompactionEvent: null,
        })) as never,
        seedWorkspace: (async () => ({
          cwdPath: `/tmp/legacy-comment-author/${TASK_ID}`,
          seededFiles: [],
          provenance: [],
        })) as never,
      },
    );

    await handler(request(), COMMENT_ID, sender);

    expect(messages.at(-1)?.content).toMatchObject({
      author: {
        id: sender.userId,
        email: sender.email,
        name: sender.name,
        avatarUrl: sender.avatarUrl,
      },
    });
  });

  test("denied legacy comment quota fails before message persistence or enqueue", async () => {
    const messages: AgentEventEnvelope[] = [];
    const queue = fakeQueue();
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(messages),
      queue as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        billingService: {
          checkQuota: async () => ({
            allowed: false,
            used: 10,
            limit: 10,
            effectiveLimit: 10,
            creditBalance: 0,
            plan: "team",
            teamUsed: 10,
            userCap: null,
            blockReason: "team_budget_exhausted",
            unlimitedBudget: false,
            remainingUsd: 0,
          }),
        },
      },
    );

    await expect(handler(request(), COMMENT_ID, ADMIN)).rejects.toMatchObject({ code: "BILLING_QUOTA_EXCEEDED" });
    expect(messages).toEqual([]);
    expect(queue.calls).toEqual([]);
  });

  test("releases the exact claim and does not enqueue when seed preparation fails", async () => {
    const released: AgentSessionTurnClaimToken[] = [];
    const queue = fakeQueue();
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(),
      queue as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        claimSession: (async () => ({
          alreadyRunning: false,
          session: { id: SESSION_ID },
          releaseToken: claimToken(),
          expiredCompactionEvent: null,
        })) as never,
        releaseClaim: async (_pool, token) => {
          released.push(token);
          return { released: true };
        },
        seedWorkspace: (async () => {
          throw new Error("seed intent failed");
        }) as never,
      },
    );

    await expect(handler(request(), COMMENT_ID, ADMIN)).rejects.toThrow("seed intent failed");
    expect(released).toEqual([claimToken()]);
    expect(queue.calls).toHaveLength(0);
  });

  test("releases the exact claim when enqueue fails after seed promotion", async () => {
    const released: AgentSessionTurnClaimToken[] = [];
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(),
      {
        enqueueAgentTurn: async () => {
          throw new Error("queue unavailable");
        },
      } as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        claimSession: (async () => ({
          alreadyRunning: false,
          session: { id: SESSION_ID },
          releaseToken: claimToken(),
          expiredCompactionEvent: null,
        })) as never,
        releaseClaim: async (_pool, token) => {
          released.push(token);
          return { released: true };
        },
        seedWorkspace: (async () => ({
          cwdPath: "/tmp/ws",
          seededFiles: [],
          provenance: [],
        })) as never,
      },
    );

    await expect(handler(request(), COMMENT_ID, ADMIN)).rejects.toThrow("queue unavailable");
    expect(released).toEqual([claimToken()]);
  });

  test("does not seed or release when the deterministic claim is busy", async () => {
    let seedCalls = 0;
    let releaseCalls = 0;
    const handler = createCommentSendAsMessageHandler(
      fakePool(),
      fakeStore(),
      fakeQueue() as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        claimSession: (async () => ({
          alreadyRunning: true,
          session: { id: SESSION_ID },
          releaseToken: null,
          expiredCompactionEvent: null,
        })) as never,
        releaseClaim: (async () => {
          releaseCalls += 1;
          return { released: true };
        }) as never,
        seedWorkspace: (async () => {
          seedCalls += 1;
          throw new Error("must not seed");
        }) as never,
      },
    );

    await expect(handler(request(), COMMENT_ID, ADMIN)).rejects.toThrow(/agent_busy/);
    expect(seedCalls).toBe(0);
    expect(releaseCalls).toBe(0);
  });
});

describe.skipIf(!DB_AVAILABLE)("createCommentSendAsMessageHandler", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  let taskId: string;
  let runId: string;
  let commentId: string;
  let auth: AuthContext;

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    userId = randomUUID();
    taskId = randomUUID();
    runId = randomUUID();
    commentId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'legacy-comment-send', $2)`, [
      teamId,
      `legacy-comment-send-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'legacy comment send', $3)`,
      [userId, `legacy-comment-send-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, agent_provider)
       VALUES ($1, 'legacy comment send', $2, $3, 'claude')`,
      [taskId, teamId, userId],
    );
    await pool.query(
      `INSERT INTO runs (id, task_id, idempotency_key, role)
       VALUES ($1, $2, $3, 'agentic')`,
      [runId, taskId, `legacy-comment-send-${runId}`],
    );
    await pool.query(
      `INSERT INTO element_comments (
         id, run_id, step_id, text, x, y, viewport, target_artifact_run_id,
         target_artifact_phase, page_slug, scope
       )
       VALUES ($1, $2, 'ui_design', 'tighten this card', 12, 34, 'desktop', $2, 'ui_design', 'pricing', 'page')`,
      [commentId, runId],
    );
    auth = {
      userId,
      email: `legacy-comment-send-${userId}@test.local`,
      name: "legacy comment send",
      userRole: "user",
      sessionToken: "test",
      teamId,
      teamName: "legacy-comment-send",
      teamRole: "member",
    };
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await rm(resolve(process.cwd(), "artifacts", taskId), { recursive: true, force: true });
  });

  test("provider-switch expiry publishes before the user message and a fan-out failure stays durable without retry duplication", async () => {
    const store = createAgentSessionStore(pool);
    const oldSession = await store.getOrCreate({
      taskId,
      provider: "claude",
      cwdPath: resolve(process.cwd(), "artifacts", taskId),
    });
    const requestId = "2026-07-27T12:34:56.987654Z";
    await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
      oldSession.id,
      requestId,
    ]);

    const queueCalls: Array<{ sessionId: string; taskId: string; messageId: string }> = [];
    const baseBus = createChatEventBus();
    const publishOrder: string[] = [];
    let expiryPublishAttempts = 0;
    const handler = createCommentSendAsMessageHandler(
      pool,
      store,
      {
        enqueueAgentTurn: async (input) => {
          queueCalls.push(input);
        },
      },
      {
        ...baseBus,
        publish(event: AgentEventEnvelope) {
          publishOrder.push(event.message_type);
          if (event.message_type === "error") {
            expiryPublishAttempts++;
            throw new Error("injected expiry fan-out failure");
          }
          baseBus.publish(event);
        },
      },
    );

    const first = await handler(
      new Request("http://localhost/comments/send-as-message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      }),
      commentId,
      auth,
    );
    expect(first.status).toBe(202);
    expect(publishOrder.slice(0, 2)).toEqual(["error", "message"]);
    expect(expiryPublishAttempts).toBe(1);
    expect(queueCalls).toHaveLength(1);

    const errors = await pool.query<{ content: unknown }>(
      `SELECT content
         FROM agent_messages
        WHERE session_id = $1
          AND message_type = 'error'`,
      [oldSession.id],
    );
    expect(errors.rows).toHaveLength(1);
    expect(errors.rows[0]?.content).toEqual({
      type: "error",
      message: "Scheduled context compaction expired because the conversation provider changed.",
      recoverable: true,
      code: "context_compaction_expired",
      requestId,
      reason: "provider_changed",
      turnContinued: true,
    });

    const firstBody = (await first.json()) as { sessionId: string };
    await store.setStatus(firstBody.sessionId, "idle");
    const retry = await handler(
      new Request("http://localhost/comments/send-as-message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      }),
      commentId,
      auth,
    );
    expect(retry.status).toBe(202);
    const retryBody = (await retry.json()) as { sessionId: string };
    expect(expiryPublishAttempts).toBe(1);
    expect(queueCalls).toHaveLength(2);
    const errorCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM agent_messages
        WHERE session_id = $1
          AND message_type = 'error'`,
      [oldSession.id],
    );
    expect(errorCount.rows[0]?.count).toBe("1");
    await store.setStatus(retryBody.sessionId, "idle");
  });

  test("real message persistence followed by enqueue failure restores the exact claim lifecycle", async () => {
    const store = createAgentSessionStore(pool);
    const active =
      (await store.getByTask(taskId)) ??
      (await store.getOrCreate({
        taskId,
        provider: "claude",
        cwdPath: resolve(process.cwd(), "artifacts", taskId),
      }));
    await store.setStatus(active.id, "idle");
    await pool.query(`UPDATE tasks SET status = 'review', agent_provider = $2 WHERE id = $1`, [
      taskId,
      active.provider,
    ]);
    const before = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM agent_messages
        WHERE session_id = $1
          AND message_type = 'message'`,
      [active.id],
    );

    const handler = createCommentSendAsMessageHandler(
      pool,
      store,
      {
        enqueueAgentTurn: async () => {
          throw new Error("injected enqueue failure");
        },
      },
      createChatEventBus(),
      {
        seedWorkspace: (async () => ({
          cwdPath: resolve(process.cwd(), "artifacts", taskId),
          seededFiles: [],
          provenance: [],
        })) as never,
      },
    );
    await expect(
      handler(
        new Request("http://localhost/comments/send-as-message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: active.provider }),
        }),
        commentId,
        auth,
      ),
    ).rejects.toThrow("injected enqueue failure");

    const restored = await pool.query<{
      session_status: string;
      task_status: string;
      provider_options: Record<string, unknown>;
      message_count: string;
    }>(
      `SELECT s.status AS session_status,
              t.status AS task_status,
              s.provider_options,
              COUNT(m.id)::text AS message_count
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
         LEFT JOIN agent_messages m ON m.session_id = s.id AND m.message_type = 'message'
        WHERE s.id = $1
        GROUP BY s.id, t.id`,
      [active.id],
    );
    expect(restored.rows[0]).toMatchObject({
      session_status: "idle",
      task_status: "review",
      message_count: String(Number(before.rows[0]?.count ?? 0) + 1),
    });
    expect(restored.rows[0]?.provider_options).toEqual(active.provider_options);
  });

  test("legacy Send-to-AI rejects a human task without session, message, queue, or task mutation", async () => {
    await pool.query(`UPDATE tasks SET source = 'human', status = 'review' WHERE id = $1`, [taskId]);
    try {
      const before = await pool.query<{ sessions: string; messages: string }>(
        `SELECT
           (SELECT COUNT(*)::text FROM agent_sessions s WHERE s.task_id = t.id) AS sessions,
           (SELECT COUNT(*)::text FROM agent_messages m JOIN agent_sessions s ON s.id = m.session_id WHERE s.task_id = t.id) AS messages
         FROM tasks t
         WHERE t.id = $1`,
        [taskId],
      );
      const queue = fakeQueue();
      const handler = createCommentSendAsMessageHandler(
        pool,
        createAgentSessionStore(pool),
        queue,
        createChatEventBus(),
      );

      await expect(
        handler(
          new Request("http://localhost/comments/send-as-message", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
          commentId,
          auth,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });

      const after = await pool.query<{ status: string; sessions: string; messages: string }>(
        `SELECT t.status,
           (SELECT COUNT(*)::text FROM agent_sessions s WHERE s.task_id = t.id) AS sessions,
           (SELECT COUNT(*)::text FROM agent_messages m JOIN agent_sessions s ON s.id = m.session_id WHERE s.task_id = t.id) AS messages
         FROM tasks t
         WHERE t.id = $1`,
        [taskId],
      );
      const beforeRow = before.rows[0];
      if (!beforeRow) throw new Error("missing pre-send human task state");
      expect(after.rows[0]).toEqual({ status: "review", ...beforeRow });
      expect(queue.calls).toEqual([]);
    } finally {
      await pool.query(`UPDATE tasks SET source = 'agent' WHERE id = $1`, [taskId]);
    }
  });
});

describe("createCommentSendAsMessageHandler on a Drive project", () => {
  const PROJECT_ID = "66666666-6666-4666-8666-666666666666";
  afterAll(() => configureDriveWriteThrough(null));

  async function seededOnDrive(onDrive: boolean): Promise<boolean | undefined> {
    configureDriveWriteThrough({ isProjectOnDrive: async (id: string) => onDrive && id === PROJECT_ID } as never);
    const base = fakePool();
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        const result = (await base.query(sql, params as never)) as unknown as { rows: Record<string, unknown>[] };
        return sql.includes("FROM element_comments")
          ? { rows: result.rows.map((row) => ({ ...row, project_id: PROJECT_ID })) }
          : result;
      },
    } as unknown as PgPool;
    let seen: boolean | undefined;
    const handler = createCommentSendAsMessageHandler(
      pool,
      fakeStore(),
      fakeQueue() as unknown as AgentMessageQueue,
      { publish() {} } as unknown as ChatEventBus,
      {
        artifactsRoot: "/tmp/legacy-comment-seed",
        claimSession: (async () => ({
          alreadyRunning: false,
          session: { id: SESSION_ID, cwd_path: `/tmp/legacy-comment-seed/${TASK_ID}` },
          releaseToken: claimToken(),
          expiredCompactionEvent: null,
        })) as never,
        seedWorkspace: (async (_pool: PgPool, input: SeedWorkspaceFromTaskOptions) => {
          seen = input.projectTreeOnDrive;
          return { cwdPath: input.cwdPath, seededFiles: [], provenance: [] };
        }) as never,
      },
    );
    expect((await handler(request(), COMMENT_ID, ADMIN)).status).toBe(202);
    return seen;
  }

  test("seeds no Files copy into the host project folder when the project runs on its Drive", async () => {
    expect(await seededOnDrive(true)).toBe(true);
  });

  test("still seeds the host folder for a project off its Drive", async () => {
    expect(await seededOnDrive(false)).toBe(false);
  });
});
