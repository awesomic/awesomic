/**
 * Phase 1 agent-worker — covers the dequeue / runOne / ack lifecycle with
 * fakes for QueueManager + AgentSessionStore + ChatEventBus + SDK queryFn.
 *
 * Locks:
 *   * runs an agent-turn job: flips status running → idle, persists envelopes
 *     to the store, publishes them on the bus, captures provider_session_id.
 *   * filters foreign jobs (payload.kind !== AGENT_TURN_JOB_TYPE) — nack
 *     so the v1 consumer can pick them up.
 *   * marks status `error` when the SDK throws mid-stream.
 *   * `enqueueAgentTurn` writes a QueueJob with the right tag.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type Redis from "ioredis";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import { recoverOrphanedAgentSessions } from "../../agent/orphan-session-recovery.ts";
import { type AgentSessionStore, createAgentSessionStore } from "../../agent/session.ts";
import { createCrashTerminalTransitionHandler } from "../agent-crash-terminal-transition.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  assistantText,
  deferred,
  initMsg,
  installAgentWorkerEnvBaseline,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
import {
  agentWorkerArtifactsRoot,
  createAgentWorker,
  fakeBus,
  fakeQueue,
  installAgentWorkerTestHooks,
  payloadJob,
  sleep,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

const DB_AVAILABLE =
  process.env.REQUIRE_DB === "1" || process.env.DATABASE_URL !== undefined ? await isDbReachable() : false;

// can't reach root cause because: local unit runs may omit PostgreSQL; REQUIRE_DB=1 makes this a hard failure in CI.

describe("createAgentWorker", () => {
  test.skipIf(!DB_AVAILABLE)(
    "a phased live worker loses to the real orphan crash owner without overwriting its durable settlement",
    async () => {
      const pool = await getTestPool();
      await pool.query(await Bun.file("src/db/migrations/217-agent-session-push-terminal-transition.sql").text());
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const unrelatedTaskId = randomUUID();
      const sessionId = randomUUID();
      const unrelatedSessionId = randomUUID();
      const scheduleId = randomUUID();
      const executionId = randomUUID();
      const q = fakeQueue();
      const b = fakeBus();
      const terminalCasReached = deferred<void>();
      const releaseTerminalCas = deferred<void>();
      let worker: ReturnType<typeof createAgentWorker> | null = null;
      let providerCalls = 0;
      let winnerCallbacks = 0;
      let winnerOutcome: string | null = null;
      let winnerSequence: bigint | null = null;
      let winnerTransitionKey: string | null = null;
      let loserSettlementCallbacks = 0;
      let loserTaskSyncs = 0;

      try {
        await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'worker terminal race', $2)`, [
          teamId,
          `worker-terminal-race-${teamId}`,
        ]);
        await pool.query(
          `INSERT INTO users (id, email, password_hash, name, team_id)
           VALUES ($1, $2, 'x', 'worker terminal race', $3)`,
          [userId, `worker-terminal-race-${userId}@test.local`, teamId],
        );
        await pool.query(
          `INSERT INTO tasks (id, title, status, team_id, created_by)
           VALUES ($1, 'worker terminal race', 'running', $2, $3)`,
          [taskId, teamId, userId],
        );
        await pool.query(
          `INSERT INTO tasks (id, title, status, team_id, created_by)
           VALUES ($1, 'unrelated queued worker', 'running', $2, $3)`,
          [unrelatedTaskId, teamId, userId],
        );
        await pool.query(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
           VALUES ($1, $2, 'claude', $3, 'idle')`,
          [sessionId, taskId, join(agentWorkerArtifactsRoot(), taskId)],
        );
        await pool.query(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, updated_at)
           VALUES ($1, $2, 'claude', $3, 'queued', NOW() - INTERVAL '3 minutes')`,
          [unrelatedSessionId, unrelatedTaskId, join(agentWorkerArtifactsRoot(), unrelatedTaskId)],
        );
        await pool.query(
          `INSERT INTO scheduled_runs (id, team_id, created_by, title, prompt, recurrence, task_id)
           VALUES ($1, $2, $3, 'worker terminal race', 'fixture prompt', '{}'::jsonb, $4)`,
          [scheduleId, teamId, userId, taskId],
        );
        await pool.query(
          `INSERT INTO scheduled_run_executions (
             id, scheduled_run_id, scheduled_for, task_id, agent_session_id, status, started_at
           ) VALUES ($1, $2, NOW(), $3, $4, 'running', NOW())`,
          [executionId, scheduleId, taskId, sessionId],
        );

        const realStore = createAgentSessionStore(pool);
        const settleTerminalBundle = realStore.settleTerminalBundle;
        if (!settleTerminalBundle) throw new Error("real store terminal bundle settlement is unavailable");
        const phasedStore = {
          ...realStore,
          async settleTerminalBundle(input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) {
            terminalCasReached.resolve(undefined);
            await releaseTerminalCas.promise;
            return settleTerminalBundle(input);
          },
        } satisfies AgentSessionStore;

        worker = createAgentWorker({
          queue: q.manager as unknown as QueueManager,
          store: phasedStore,
          bus: b.bus,
          resolvePrompt: async () => "user-authored turn",
          queryFn: async function* () {
            providerCalls += 1;
            yield initMsg();
            yield assistantText("done");
            yield resultSuccess();
          },
          onTurnSettled: async () => {
            loserSettlementCallbacks += 1;
          },
          syncTaskStatus: async () => {
            loserTaskSyncs += 1;
          },
          pollMs: 5,
        });
        q.manager.enqueue(payloadJob({ sessionId, taskId, messageId: randomUUID() }));
        worker.start();
        await Promise.race([
          terminalCasReached.promise,
          sleep(2_000).then(() => {
            throw new Error(
              `live worker did not reach terminal CAS (processed=${worker?.processed ?? -1}, acked=${q.acked.length}, nacked=${q.nacked.length})`,
            );
          }),
        ]);

        const recoveryPool = {
          ...pool,
          connect: pool.connect.bind(pool),
          async query(sql: string, params?: unknown[]) {
            if (sql.includes("WITH stale_claims") && sql.includes("compaction_claim_token")) {
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes("SELECT id FROM agent_sessions") && sql.includes("status = 'running'")) {
              return { rows: [{ id: sessionId }], rowCount: 1 };
            }
            if (sql.includes("SELECT id FROM agent_sessions") && sql.includes("status = 'queued'")) {
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes("JOIN tasks t") && sql.includes("t.status IN ('failed', 'completed')")) {
              return { rows: [], rowCount: 0 };
            }
            return pool.query(sql, params);
          },
        } as PgPool;
        const crashHandler = createCrashTerminalTransitionHandler({
          pool,
          notifyTaskSettled(transition) {
            winnerCallbacks += 1;
            winnerOutcome = transition.outcome;
            winnerSequence = transition.sequence;
            winnerTransitionKey = transition.transitionKey;
          },
        });
        const recovered = await recoverOrphanedAgentSessions({
          pool: recoveryPool,
          redis: { eval: async () => [] } as unknown as Redis,
          bus: b.bus,
          logger: { info: () => undefined, error: () => undefined },
          onPushTerminalTransition: crashHandler,
        });
        expect(recovered.marked_error).toBe(1);
        expect(
          (
            await pool.query<{ status: string }>("SELECT status FROM agent_sessions WHERE id = $1", [
              unrelatedSessionId,
            ])
          ).rows,
        ).toEqual([{ status: "queued" }]);
        releaseTerminalCas.resolve(undefined);
        await waitFor(() => worker?.processed === 1, 2_000);
        await worker.stop();
        worker = null;

        expect(providerCalls).toBe(1);
        expect(winnerCallbacks).toBe(1);
        expect(winnerOutcome as string | null).toBe("failed");
        expect(winnerSequence as bigint | null).toBe(1n);
        expect(winnerTransitionKey).toBeTruthy();
        expect(winnerTransitionKey).not.toContain(sessionId);
        expect(loserSettlementCallbacks).toBe(0);
        expect(loserTaskSyncs).toBe(0);
        expect(q.acked).toHaveLength(1);
        expect(q.nacked).toHaveLength(0);

        expect(
          (
            await pool.query<{ status: string; sequence: string; turn_count: number }>(
              `SELECT status, push_terminal_transition_seq::text AS sequence, turn_count
                 FROM agent_sessions WHERE id = $1`,
              [sessionId],
            )
          ).rows,
        ).toEqual([{ status: "error", sequence: "1", turn_count: 0 }]);
        expect((await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId])).rows).toEqual(
          [{ status: "failed" }],
        );
        const execution = (
          await pool.query<{ status: string; finished_at: Date | null; error: string | null }>(
            `SELECT status, finished_at, error FROM scheduled_run_executions WHERE id = $1`,
            [executionId],
          )
        ).rows[0];
        expect(execution).toMatchObject({ status: "failed", error: "Agent session ended during crash recovery" });
        expect(execution?.finished_at).toBeInstanceOf(Date);
        const terminalLifecycles = (
          await pool.query<{ status: string | null }>(
            `SELECT content->>'status' AS status
               FROM agent_messages
              WHERE session_id = $1
                AND message_type = 'lifecycle'
                AND content->>'status' IN ('idle', 'error')
              ORDER BY seq`,
            [sessionId],
          )
        ).rows;
        expect(terminalLifecycles).toEqual([{ status: "error" }]);
      } finally {
        releaseTerminalCas.resolve(undefined);
        await worker?.stop().catch(() => undefined);
        await pool.query("DELETE FROM scheduled_runs WHERE id = $1", [scheduleId]);
        await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [[taskId, unrelatedTaskId]]);
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
        await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
      }
    },
    15_000,
  );
});
