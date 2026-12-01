/**
 * A memory-transfer chat keeps working after its transfer finished. Settling the transfer turn
 * completes the task, and migration 261's trigger purges the pasted source. The person's next
 * message is an ordinary turn: when it succeeds, the worker must settle the chat `idle` with its
 * lifecycle row, exactly like any other chat. Left `running`, the orphan sweep later marks the
 * finished chat as failed and the person's next message waits for that sweep.
 *
 * Driven through the real worker wiring (`createAgentWorker` with a real pool), so the test
 * exercises whatever the worker's terminal settlement consults before it settles.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import { createAgentSessionStore } from "../../agent/session.ts";
import { createProjectTransferService } from "../../projects/project-transfer-service.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  resultError,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
import {
  agentWorkerArtifactsRoot,
  createAgentWorker,
  fakeBus,
  fakeQueue,
  installAgentWorkerTestHooks,
  payloadJob,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

const DB_AVAILABLE =
  process.env.REQUIRE_DB === "1" || process.env.DATABASE_URL !== undefined ? await isDbReachable() : false;

// can't reach root cause because: local unit runs may omit PostgreSQL; REQUIRE_DB=1 makes this a hard failure in CI.

async function seedTransferChat(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'transfer follow-up', $2)`, [
    teamId,
    `transfer-follow-up-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `transfer-follow-up-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [userId, teamId]);
  const transfer = await createProjectTransferService(pool).createTransferJob({
    userId,
    teamId,
    externalContent: "Projects: a landing page for a bakery.",
    includeProjects: false,
    executionContext: { provider: "cursor", requestedProvider: "cursor", model: "cursor/auto" },
  });
  // The provider lane is not what this test is about; the worker's scripted provider stands in.
  await pool.query(`UPDATE agent_sessions SET provider = 'claude', cwd_path = $2 WHERE id = $1`, [
    transfer.sessionId,
    join(agentWorkerArtifactsRoot(), transfer.taskId),
  ]);
  await pool.query(`UPDATE tasks SET agent_provider = 'claude' WHERE id = $1`, [transfer.taskId]);
  const cleanup = async () => {
    await pool.query(`DELETE FROM memory_transfer_actions WHERE id = $1`, [transfer.actionId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [transfer.taskId]);
    await pool.query(`DELETE FROM memberships WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  };
  return { ...transfer, userId, cleanup };
}

async function chatState(pool: PgPool, ids: { sessionId: string; actionId: string }) {
  const row = await pool.query<{ session: string; task: string; source_purged: boolean }>(
    `SELECT s.status AS session, t.status AS task, a.external_content IS NULL AS source_purged
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
       JOIN memory_transfer_actions a ON a.session_id = s.id
      WHERE s.id = $1 AND a.id = $2`,
    [ids.sessionId, ids.actionId],
  );
  const lifecycles = await pool.query<{ status: string }>(
    `SELECT content->>'status' AS status FROM agent_messages
      WHERE session_id = $1 AND message_type = 'lifecycle' AND content->>'status' IN ('idle', 'error')
      ORDER BY seq`,
    [ids.sessionId],
  );
  return { ...row.rows[0], lifecycles: lifecycles.rows.map((lifecycle) => lifecycle.status) };
}

describe("a memory-transfer chat after its transfer finished", () => {
  test.skipIf(!DB_AVAILABLE)(
    "the person's next successful turn settles the chat idle with its lifecycle row",
    async () => {
      const pool = await getTestPool();
      const chat = await seedTransferChat(pool);
      const q = fakeQueue();
      const b = fakeBus();
      let worker: ReturnType<typeof createAgentWorker> | null = null;
      try {
        worker = createAgentWorker({
          queue: q.manager as unknown as QueueManager,
          store: createAgentSessionStore(pool),
          bus: b.bus,
          pool,
          resolvePrompt: async () => "user-authored turn",
          queryFn: mockQuery([initMsg(), resultSuccess()]),
          pollMs: 5,
        });
        worker.start();

        // The transfer turn itself: settling it completes the task, and the trigger purges the source.
        q.manager.enqueue(payloadJob({ sessionId: chat.sessionId, taskId: chat.taskId, messageId: chat.messageId }));
        await waitFor(() => worker?.processed === 1, 15_000);
        expect(await chatState(pool, chat)).toEqual({
          session: "idle",
          task: "completed",
          source_purged: true,
          lifecycles: ["idle"],
        });

        // The person keeps chatting. Their next turn succeeds like any other. Admission (the post
        // route's `queued` write) is not under test: the worker claims the idle chat the same way.
        const followUpId = randomUUID();
        await pool.query(
          `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
           VALUES ($1, $2, (SELECT MAX(seq) + 1 FROM agent_messages WHERE session_id = $2), 'user', 'message', $3)`,
          [
            followUpId,
            chat.sessionId,
            JSON.stringify({ type: "message", role: "user", text: "Thanks!", author: { id: chat.userId } }),
          ],
        );
        q.manager.enqueue(payloadJob({ sessionId: chat.sessionId, taskId: chat.taskId, messageId: followUpId }));
        await waitFor(() => worker?.processed === 2, 15_000);
        await worker.stop();
        worker = null;

        expect(q.acked).toHaveLength(2);
        expect(q.nacked).toHaveLength(0);
        expect(await chatState(pool, chat)).toEqual({
          session: "idle",
          task: "completed",
          source_purged: true,
          lifecycles: ["idle", "idle"],
        });
      } finally {
        await worker?.stop().catch(() => undefined);
        await chat.cleanup();
      }
    },
    40_000,
  );

  test.skipIf(!DB_AVAILABLE)(
    "a failed transfer turn keeps the pasted source until a later turn succeeds",
    async () => {
      const pool = await getTestPool();
      const chat = await seedTransferChat(pool);
      const q = fakeQueue();
      const b = fakeBus();
      const outcomes = [resultError(), resultSuccess()];
      let worker: ReturnType<typeof createAgentWorker> | null = null;
      try {
        worker = createAgentWorker({
          queue: q.manager as unknown as QueueManager,
          store: createAgentSessionStore(pool),
          bus: b.bus,
          pool,
          resolvePrompt: async () => "user-authored turn",
          queryFn: (params) => {
            const outcome = outcomes.shift();
            if (!outcome) throw new Error("unexpected provider turn");
            return mockQuery([initMsg(), outcome])(params);
          },
          pollMs: 5,
        });
        worker.start();

        q.manager.enqueue(payloadJob({ sessionId: chat.sessionId, taskId: chat.taskId, messageId: chat.messageId }));
        await waitFor(() => worker?.processed === 1, 15_000);
        expect(await chatState(pool, chat)).toEqual({
          session: "error",
          task: "failed",
          source_purged: false,
          lifecycles: ["error"],
        });

        const retryId = randomUUID();
        await pool.query(
          `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
           VALUES ($1, $2, (SELECT MAX(seq) + 1 FROM agent_messages WHERE session_id = $2), 'user', 'message', $3)`,
          [
            retryId,
            chat.sessionId,
            JSON.stringify({ type: "message", role: "user", text: "Try again", author: { id: chat.userId } }),
          ],
        );
        q.manager.enqueue(payloadJob({ sessionId: chat.sessionId, taskId: chat.taskId, messageId: retryId }));
        await waitFor(() => worker?.processed === 2, 15_000);
        await worker.stop();
        worker = null;

        expect(await chatState(pool, chat)).toEqual({
          session: "idle",
          task: "completed",
          source_purged: true,
          lifecycles: ["error", "idle"],
        });
      } finally {
        await worker?.stop().catch(() => undefined);
        await chat.cleanup();
      }
    },
    40_000,
  );
});
