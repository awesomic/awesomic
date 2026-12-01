/**
 * Production 2026-11-08 → 11-11, replayed over real PostgreSQL rows.
 *
 * One chat failed three turns in a row, so the runaway-turn guard capped it and its session sat
 * at `error`. Another chat's agent then kept posting into it. Each post leaves a labeled note
 * that names its destination turn, and that turn's user row is written only when the worker
 * starts the turn. The guard refuses to start it, so the row never lands and the note stays owed.
 * The delivery reconciler re-queues every owed note every 30 seconds, and every pass tripped the
 * guard again: 46,669 guard trips in 24 hours, one session, never archived.
 *
 * Proven here, end to end with the real reconciler, the real worker job handler and the real
 * terminal store: the guard's archive lands on the first pass, no provider turn runs, and the
 * next reconciler scan finds nothing left to re-queue. Both caps are covered.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { type AgentSessionStore, createAgentSessionStore } from "@/agent/session.ts";
import { createProjectChatsDeliveryReconciler } from "@/projects/project-chats-delivery-reconciler.ts";
import type { AgentTurnJobPayload } from "../agent-turn-contract.ts";
import { createAgentWorkerLifecycle } from "../agent-worker-lifecycle.ts";
import type { QueueManager } from "../queue-manager.ts";
import { settleRunawayCap } from "../runaway-guard-evidence.ts";
import type { WorkerTerminalSettlementContext } from "../terminal-session-settlement.ts";
import { installAgentWorkerEnvBaseline } from "./agent-worker-test-fixtures.ts";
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

/** A chat the guard capped, holding one post from another chat whose turn never started. */
async function seedCappedChatWithOwedPosts(
  pool: PgPool,
  counters: { failureCount: number; turnCount: number },
  posts: number,
) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const sourceTaskId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const lastUserTurn = randomUUID();
  const destinationTurnIds = Array.from({ length: posts }, () => randomUUID());
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'runaway', $2)`, [teamId, `runaway-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status) VALUES ($1, 'orchestrator', $2, $3, 'completed')`,
    [sourceTaskId, teamId, userId],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status) VALUES ($1, 'capped', $2, $3, 'failed')`,
    [taskId, teamId, userId],
  );
  // The last turn that ran claimed the chat and failed; the guard's cap is now reached.
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, failure_count, turn_count, provider_options)
     VALUES ($1, $2, 'claude', $3, 'error', $4, $5, $6::jsonb)`,
    [
      sessionId,
      taskId,
      join(agentWorkerArtifactsRoot(), taskId),
      counters.failureCount,
      counters.turnCount,
      JSON.stringify({ studio_turn_claim_message_id: lastUserTurn, studio_turn_claim_nonce: randomUUID() }),
    ],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb),
            ($4, $2, 2, 'system', 'lifecycle', '{"type":"lifecycle","status":"error"}'::jsonb)`,
    [
      lastUserTurn,
      sessionId,
      JSON.stringify({ type: "message", role: "user", text: "Build it", author: { id: userId } }),
      randomUUID(),
    ],
  );
  // The other chat's posts: the notes people read, each naming a destination turn with no user row.
  for (const [index, destinationTurnId] of destinationTurnIds.entries()) {
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, $3, 'assistant', 'message', $4::jsonb)`,
      [
        randomUUID(),
        sessionId,
        3 + index,
        JSON.stringify({
          type: "message",
          role: "assistant",
          text: "From the orchestrator: next step.",
          agentPost: {
            sourceTaskId,
            sourceTitle: "orchestrator",
            sourceMessageId: randomUUID(),
            destinationTurnId,
            acceptedAtStopGeneration: 0,
            requestedBy: { id: userId, name: "owner" },
          },
        }),
      ],
    );
  }
  const cleanup = async () => {
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[taskId, sourceTaskId]]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  };
  return { taskId, sessionId, lastUserTurn, destinationTurnIds, cleanup };
}

async function runGuardLoop(
  counters: { failureCount: number; turnCount: number },
  maxSessionTurns: number,
  options: { posts?: number; concurrency?: number } = {},
) {
  const pool = await getTestPool();
  const chat = await seedCappedChatWithOwedPosts(pool, counters, options.posts ?? 1);
  const realStore = createAgentSessionStore(pool);
  const settleTerminalBundle = realStore.settleTerminalBundle;
  if (!settleTerminalBundle) throw new Error("real store terminal bundle settlement is unavailable");
  const archiveAttempts: string[] = [];
  const store = {
    ...realStore,
    async settleTerminalBundle(input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) {
      if (input.status === "archived") archiveAttempts.push(input.turnId);
      return settleTerminalBundle(input);
    },
  } satisfies AgentSessionStore;
  const q = fakeQueue();
  const reEnqueued: AgentTurnJobPayload[] = [];
  const reconciler = createProjectChatsDeliveryReconciler({
    pool,
    queue: {
      enqueueAgentTurn: async (payload) => {
        // The reconciler scans every chat in the shared test database; only this chat is under test.
        if (payload.sessionId !== chat.sessionId) return;
        reEnqueued.push(payload as AgentTurnJobPayload);
        await q.manager.enqueue(payloadJob(payload as AgentTurnJobPayload));
      },
    },
  });
  let providerCalls = 0;
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store,
    bus: fakeBus().bus,
    pool,
    maxConsecutiveTurnFailures: 3,
    maxSessionTurns,
    concurrency: options.concurrency ?? 1,
    resolvePrompt: async () => "never reached",
    queryFn: async function* () {
      providerCalls += 1;
      yield* [];
    },
    pollMs: 5,
  });
  worker.start();
  try {
    // Three reconciler scans, each followed by the worker draining what it queued.
    for (let scan = 0; scan < 3; scan += 1) {
      const before = q.acked.length + q.nacked.length;
      const queuedBefore = reEnqueued.length;
      await reconciler.runOnce();
      const queued = reEnqueued.length - queuedBefore;
      if (queued > 0) await waitFor(() => q.acked.length + q.nacked.length >= before + queued, 5_000);
    }
    const session = (
      await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [chat.sessionId])
    ).rows[0];
    const stopRows = (
      await pool.query<{ message_type: string }>(
        `SELECT message_type FROM agent_messages
          WHERE session_id = $1 AND role = 'system' AND seq > 2 ORDER BY seq`,
        [chat.sessionId],
      )
    ).rows.map((row) => row.message_type);
    return {
      providerCalls,
      archiveAttempts,
      reEnqueued: reEnqueued.map((payload) => payload.messageId),
      nacked: q.nacked.length,
      sessionStatus: session?.status,
      stopRows,
      chat,
    };
  } finally {
    await worker.stop().catch(() => undefined);
    await chat.cleanup();
  }
}

/**
 * What three reconciler scans leave behind. On the broken worker every scan re-queued the post,
 * every pass tripped the guard, and the chat stayed `error` with no stop row.
 */
function expectClosedOnce(result: Awaited<ReturnType<typeof runGuardLoop>>): void {
  const firstPost = result.chat.destinationTurnIds.slice(0, 1);
  expect({
    providerCalls: result.providerCalls,
    nacked: result.nacked,
    reEnqueued: result.reEnqueued,
    archiveAttempts: result.archiveAttempts,
    sessionStatus: result.sessionStatus,
    stopRows: result.stopRows,
  }).toEqual({
    providerCalls: 0,
    nacked: 0,
    // One guard trip, one archive; the second and third scans owe nothing.
    reEnqueued: firstPost,
    archiveAttempts: firstPost,
    sessionStatus: "archived",
    stopRows: ["error", "lifecycle"],
  });
}

function workerContext(pool: PgPool): WorkerTerminalSettlementContext {
  const store = createAgentSessionStore(pool);
  const bus = { publish: () => undefined };
  const log = { info() {}, debug() {}, error() {}, warn() {} };
  return {
    owner: "worker",
    recordActivation: null,
    store,
    ...createAgentWorkerLifecycle({ store, bus: bus as never, log: log as never }),
    syncTaskStatus: async () => undefined,
    publishEnvelope: bus.publish,
    log,
  };
}

// can't reach root cause because: local unit runs may omit PostgreSQL; REQUIRE_DB=1 makes this a hard failure in CI.
describe.skipIf(!DB_AVAILABLE)("a capped chat holding a post another chat's agent sent", () => {
  test("the failure cap archives the chat once and the reconciler stops re-queuing its post", async () => {
    expectClosedOnce(await runGuardLoop({ failureCount: 3, turnCount: 55 }, 0));
  }, 20_000);

  test("the turn cap archives the chat once and the reconciler stops re-queuing its post", async () => {
    expectClosedOnce(await runGuardLoop({ failureCount: 0, turnCount: 55 }, 50));
  }, 20_000);

  test("posts picked up at the same time leave one stop, not one per post", async () => {
    // Production held ~16 owed posts on the chat. The real queue runs one job per chat at a time;
    // the fake queue here does not, so two posts reach the guard together and the claim fence
    // is what keeps the second archive from writing a second stop.
    const result = await runGuardLoop({ failureCount: 3, turnCount: 55 }, 0, { posts: 2, concurrency: 2 });
    expect([...result.reEnqueued].sort()).toEqual([...result.chat.destinationTurnIds].sort());
    expect(result.providerCalls).toBe(0);
    expect(result.nacked).toBe(0);
    expect(result.sessionStatus).toBe("archived");
    expect(result.stopRows).toEqual(["error", "lifecycle"]);
  }, 20_000);

  test("a person's message that claimed the chat after the guard looked keeps the chat", async () => {
    const pool = await getTestPool();
    const chat = await seedCappedChatWithOwedPosts(pool, { failureCount: 0, turnCount: 55 }, 1);
    try {
      const observed = await createAgentSessionStore(pool).getById(chat.sessionId);
      if (!observed) throw new Error("seeded session is missing");
      // The person sends a message: a new claim and their user row land before the guard settles.
      const newTurn = randomUUID();
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'queued',
                provider_options = provider_options || jsonb_build_object(
                  'studio_turn_claim_nonce', $2::text, 'studio_turn_claim_message_id', $3::text)
          WHERE id = $1`,
        [chat.sessionId, randomUUID(), newTurn],
      );
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 10, 'user', 'message', '{"type":"message","role":"user","text":"Try again"}'::jsonb)`,
        [newTurn, chat.sessionId],
      );
      const [postTurn] = chat.destinationTurnIds;
      const ackSafe = await settleRunawayCap(workerContext(pool), {
        session: observed,
        turnId: postTurn ?? "",
        cap: { reason: "stopped after reaching the 50-turn limit", causeCode: "turn_limit_reached" },
        archive: async () => undefined,
      });
      const after = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [
        chat.sessionId,
      ]);
      const stopRows = await pool.query(
        `SELECT 1 FROM agent_messages WHERE session_id = $1 AND role = 'system' AND seq > 10`,
        [chat.sessionId],
      );
      // Acknowledged without writing: the newer claim's own delivery decides what happens to it.
      expect({ ackSafe, status: after.rows[0]?.status, stopRows: stopRows.rows.length }).toEqual({
        ackSafe: true,
        status: "queued",
        stopRows: 0,
      });
    } finally {
      await chat.cleanup();
    }
  }, 20_000);
});
