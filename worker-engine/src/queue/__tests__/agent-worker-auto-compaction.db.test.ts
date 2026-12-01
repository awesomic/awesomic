import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import type { ChatEventBus } from "../../agent/chat-event-bus.ts";
import {
  autoCompactThresholdTokens,
  contextWindowTokensForModel,
} from "../../agent/compaction/auto-compact-trigger.ts";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import type { AgentSessionStore } from "../../agent/session.ts";
import { loadTaskConversationContextPrompt } from "../../agent/task-conversation-context.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "../../agent/turn-start.ts";
import type { AgentEventEnvelope, AgentProviderId, AgentSessionStatus } from "../../shared/types/events.ts";
import { type AgentWorkerDeps, isTerminalLifecycleEnvelope } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import { initMsg, installAgentWorkerEnvBaseline, mockQuery, resultSuccess } from "./agent-worker-test-fixtures.ts";
import {
  agentWorkerArtifactsRoot,
  createAgentWorker,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  payloadJob,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

const DB_AVAILABLE =
  process.env.REQUIRE_DB === "1" || process.env.DATABASE_URL !== undefined ? await isDbReachable() : false;

// can't reach root cause because: local unit runs may omit PostgreSQL; REQUIRE_DB=1 makes this a hard failure in CI.
describe.skipIf(!DB_AVAILABLE)("automatic context compaction finalization", () => {
  async function runAutoCompactionCase(
    options: {
      dbStatus?: AgentSessionStatus;
      workerStatus?: AgentSessionStatus;
      trigger?: "auto" | "deferred";
      provider?: AgentProviderId;
      messageCount?: number;
      cancelDuringSummary?: boolean;
      interruptDuringLoad?: boolean;
      interruptDuringSummary?: boolean;
      interruptAfterCommit?: boolean;
      scheduleDuringSummary?: boolean;
      failureCount?: number;
      maxConsecutiveTurnFailures?: number;
      summarize?: NonNullable<AgentWorkerDeps["compactSummarize"]>;
      failFinalizeAt?: "connect" | "begin" | "provider_reset";
      throwOnBoundaryPublish?: boolean;
      model?: string;
      /** The provider-reported context size of the last turn; null = the turn measured none. */
      contextTokens?: number | null;
      /** Root-transcript characters stored in the database, for the estimate used without an observation. */
      transcriptChars?: number;
      /** Billed usage for the session — present to prove the trigger never reads it. */
      billedUsage?: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number };
      autoCompactWindowFraction?: number;
    } = {},
  ) {
    const pool = await getTestPool();
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const trigger = options.trigger ?? "auto";
    const provider = options.provider ?? "claude";
    const deferredRequestId = "2026-07-27T12:34:56.123456Z";
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'worker-auto-compact', $2)`, [
      teamId,
      `worker-auto-compact-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'worker-auto-compact', $3)`,
      [userId, `worker-auto-compact-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by)
       VALUES ($1, 'worker-auto-compact', $2, $3)`,
      [taskId, teamId, userId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, provider_session_id, cwd_path, status)
       VALUES ($1, $2, $3, 'provider-thread-before-auto', $4, $5)`,
      [sessionId, taskId, provider, join(agentWorkerArtifactsRoot(), taskId), options.dbStatus ?? "running"],
    );
    if (trigger === "deferred") {
      await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
        sessionId,
        deferredRequestId,
      ]);
    }
    if (options.billedUsage) {
      await pool.query(
        `INSERT INTO usage_records (
           session_id, user_id, team_id, type, model, input_tokens, output_tokens,
           cache_creation_input_tokens, cost_usd
         )
         VALUES ($1, $2, $3, 'token', $4, $5, $6, $7, 0)`,
        [
          sessionId,
          userId,
          teamId,
          options.model ?? "claude-haiku-4-5",
          options.billedUsage.inputTokens,
          options.billedUsage.outputTokens,
          options.billedUsage.cacheCreationInputTokens,
        ],
      );
    }
    const contextTokens = options.contextTokens === undefined ? 120 : options.contextTokens;
    if (contextTokens !== null) {
      await pool.query(
        `UPDATE agent_sessions SET last_context_tokens = $2, last_context_tokens_at = now() WHERE id = $1`,
        [sessionId, contextTokens],
      );
    }
    if (options.transcriptChars !== undefined) {
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
        [randomUUID(), sessionId, JSON.stringify({ type: "message", text: "t".repeat(options.transcriptChars) })],
      );
    }

    const order: string[] = [];
    const transactionPool = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "connect") {
          return async () => {
            if (options.failFinalizeAt === "connect") throw new Error("SECRET_CONNECT_ERROR");
            const client = await target.connect();
            return new Proxy(client, {
              get(clientTarget, clientProperty, clientReceiver) {
                if (clientProperty === "query") {
                  return async (sql: string, params?: unknown[]) => {
                    if (options.failFinalizeAt === "begin" && sql.trim() === "BEGIN") {
                      throw new Error("SECRET_BEGIN_ERROR");
                    }
                    if (options.failFinalizeAt === "provider_reset" && sql.includes("SET provider_session_id = NULL")) {
                      throw new Error("SECRET_FINALIZE_ERROR");
                    }
                    const result = await clientTarget.query(sql, params);
                    if (sql.trim() === "COMMIT") order.push("commit");
                    return result;
                  };
                }
                const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                return typeof value === "function" ? value.bind(clientTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;

    const s = fakeStore();
    s.session.id = sessionId;
    s.session.task_id = taskId;
    s.session.cwd_path = join(agentWorkerArtifactsRoot(), taskId);
    s.session.provider = provider;
    s.session.status = options.workerStatus ?? options.dbStatus ?? "running";
    s.session.failure_count = options.failureCount ?? 0;
    s.session.provider_session_id = "provider-thread-before-auto";
    for (let i = 1; i <= (options.messageCount ?? 6); i++) {
      s.messages.push({
        id: randomUUID(),
        session_id: sessionId,
        seq: i,
        role: i % 2 === 0 ? "assistant" : "user",
        message_type: "message",
        content: {
          type: "message",
          role: i % 2 === 0 ? "assistant" : "user",
          text: `auto compact turn ${i}`,
        },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      });
    }
    const baseBus = fakeBus();
    const compactPublished: AgentEventEnvelope[] = [];
    const errorPublished: AgentEventEnvelope[] = [];
    const bus: ChatEventBus = {
      ...baseBus.bus,
      publish(event) {
        if (event.message_type === "compact_boundary") {
          order.push("publish");
          compactPublished.push(event);
          // The production store reloads this just-committed database row.
          // Mirror that fact into the in-memory test store before resume seeding.
          if (!s.messages.some((message) => message.id === event.id)) s.messages.push(event);
          if (options.throwOnBoundaryPublish) throw new Error("SECRET_PUBLISH_ERROR");
        }
        if (event.message_type === "error") {
          order.push("publish_error");
          errorPublished.push(event);
        }
        baseBus.bus.publish(event);
      },
    };
    const q = fakeQueue();
    const telemetry: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const providerPrompts: string[] = [];
    const interruptRegistry = createAgentInterruptRegistry();
    const interruptObservation: { wasRegistered: boolean | null } = { wasRegistered: null };
    let postCommitInterruptTriggered = false;
    const interruptAfterCommittedBoundary = async () => {
      if (!options.interruptAfterCommit || compactPublished.length === 0 || postCommitInterruptTriggered) return;
      postCommitInterruptTriggered = true;
      interruptObservation.wasRegistered = interruptRegistry.interrupt(sessionId);
      if (!interruptObservation.wasRegistered) {
        await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);
      }
    };
    const settleTerminalBundle = s.store.settleTerminalBundle?.bind(s.store);
    if (!settleTerminalBundle) throw new Error("Atomic terminal settlement is unavailable");
    const store: AgentSessionStore = {
      ...s.store,
      async setStatus(id, status) {
        await s.store.setStatus(id, status);
        if (
          (options.interruptDuringLoad || options.interruptDuringSummary || options.interruptAfterCommit) &&
          status === "interrupted"
        ) {
          await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);
        }
      },
      async finalizeWithTask(id, finalizedTaskId, status, finalizeOptions) {
        const result = await s.store.finalizeWithTask?.(id, finalizedTaskId, status, finalizeOptions);
        if (
          result.flipped &&
          (options.interruptDuringLoad || options.interruptDuringSummary || options.interruptAfterCommit) &&
          status === "interrupted"
        ) {
          await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);
        }
        return result;
      },
      async settleTerminalBundle(input) {
        const receipt = await settleTerminalBundle(input);
        if (
          receipt.durable &&
          receipt.ownsTerminalSettlement &&
          (options.interruptDuringLoad || options.interruptDuringSummary || options.interruptAfterCommit) &&
          input.status === "interrupted"
        ) {
          await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);
        }
        return receipt;
      },
      async loadMessages() {
        if (options.interruptDuringLoad && interruptObservation.wasRegistered === null) {
          interruptObservation.wasRegistered = interruptRegistry.interrupt(sessionId);
        }
        await interruptAfterCommittedBoundary();
        return s.store.loadMessages();
      },
    };
    let summaryCalls = 0;
    const summarize = options.summarize ?? (async () => "SECRET_RECAP");
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store,
      bus,
      pool: transactionPool,
      interruptRegistry,
      resolvePrompt: async () => "continue after compaction",
      loadTaskConversationContext: async (input) => {
        await interruptAfterCommittedBoundary();
        return loadTaskConversationContextPrompt(transactionPool, input);
      },
      resolveRuntimeConfig: async () => ({ provider, allowedTools: [] }),
      queryFn: (params) => {
        order.push("provider");
        providerPrompts.push(typeof params.prompt === "string" ? params.prompt : "");
        return mockQuery([initMsg(), resultSuccess()])(params);
      },
      ...(provider === "cursor"
        ? {
            sessionBudgetGuard: {
              async getState() {
                return { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
              },
              async bump() {
                return { spentUsd: 0, budgetUsd: 20, remainingUsd: 20, paused: false };
              },
              async claimEstimatedSpendOccurrence() {
                return true;
              },
              async recordEstimatedSpend() {
                return { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
              },
            },
          }
        : {}),
      // A near-zero default fraction yields a threshold of 1 token on the 1M
      // default session model, so compaction-path tests trigger deterministically.
      autoCompactWindowFraction: options.autoCompactWindowFraction ?? 0.000001,
      compactSummarize: async (...args) => {
        summaryCalls++;
        if (options.cancelDuringSummary) {
          await pool.query(`UPDATE agent_sessions SET compact_requested_at = NULL WHERE id = $1`, [sessionId]);
        }
        if (options.interruptDuringSummary) {
          interruptObservation.wasRegistered = interruptRegistry.interrupt(sessionId);
          if (!interruptObservation.wasRegistered) {
            await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);
          }
        }
        if (options.scheduleDuringSummary) {
          await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
            sessionId,
            deferredRequestId,
          ]);
        }
        return summarize(...args);
      },
      maxConsecutiveTurnFailures: options.maxConsecutiveTurnFailures,
      compactionLogger: { info: (message, fields) => telemetry.push({ message, fields }) },
      pollMs: 5,
    });

    try {
      q.manager.enqueue(
        payloadJob({
          sessionId,
          taskId,
          messageId: randomUUID(),
          ...(options.model ? { model: options.model } : {}),
        }),
      );
      worker.start();
      // A condition wait: 10 s only bounds a loaded CI runner, where a full job against PostgreSQL
      // took past the old 2 s; a healthy run still returns as soon as the job is processed.
      await waitFor(
        () => (trigger === "deferred" && options.failFinalizeAt ? q.nacked.length >= 1 : worker.processed >= 1),
        10_000,
      );
      await worker.stop();
      const session = await pool.query<{
        status: string;
        provider_session_id: string | null;
        compaction_claim_token: string | null;
        request_id: string | null;
      }>(
        `SELECT status,
                provider_session_id,
                compaction_claim_token::text,
                CASE WHEN compact_requested_at IS NULL THEN NULL
                     ELSE to_char(
                       compact_requested_at AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                     )
                END AS request_id
           FROM agent_sessions
          WHERE id = $1`,
        [sessionId],
      );
      const boundaries = await pool.query<{
        id: string;
        session_id: string;
        seq: string | number;
        role: string;
        message_type: string;
        content: unknown;
        parent_id: string | null;
        subagent_id: string | null;
        created_at: Date;
      }>(
        `SELECT id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
           FROM agent_messages
          WHERE session_id = $1
            AND message_type = 'compact_boundary'`,
        [sessionId],
      );
      const errors = await pool.query<{
        id: string;
        session_id: string;
        seq: string | number;
        role: string;
        message_type: string;
        content: unknown;
        parent_id: string | null;
        subagent_id: string | null;
        created_at: Date;
      }>(
        `SELECT id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
           FROM agent_messages
          WHERE session_id = $1
            AND message_type = 'error'`,
        [sessionId],
      );
      return {
        order,
        compactPublished,
        errorPublished,
        telemetry,
        providerPrompts,
        summaryCalls,
        statusHistory: s.statusHistory,
        terminalLifecycles: baseBus.published.filter(isTerminalLifecycleEnvelope),
        interruptWasRegistered: interruptObservation.wasRegistered,
        session: session.rows[0],
        boundaries: boundaries.rows,
        errors: errors.rows,
        deferredRequestId,
        queue: q,
      };
    } finally {
      await worker.stop().catch(() => undefined);
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  }

  test("auto commits running to running, publishes the exact row after COMMIT, and seeds the recap", async () => {
    const result = await runAutoCompactionCase();
    expect(result.order.slice(0, 2)).toEqual(["commit", "publish"]);
    expect(result.compactPublished).toHaveLength(1);
    expect(result.boundaries).toHaveLength(1);
    const persistedBoundary = result.boundaries[0];
    if (!persistedBoundary) throw new Error("persisted auto boundary missing");
    expect(result.compactPublished[0] as unknown).toEqual({
      ...persistedBoundary,
      seq: Number(persistedBoundary.seq),
    });
    expect(result.session).toEqual({
      status: "running",
      provider_session_id: null,
      compaction_claim_token: null,
      request_id: null,
    });
    expect(result.providerPrompts[0]).toContain("SECRET_RECAP");
    expect(result.telemetry).toHaveLength(1);
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: {
        trigger: "auto",
        outcome: "committed",
        reason: null,
        model: "claude-sonnet-5-5",
        context_window_tokens: 1_000_000,
        context_window_fallback: false,
        window_fraction: 0.000001,
        effective_threshold_tokens: 1,
        context_tokens: 120,
        context_source: "observed",
      },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_RECAP");
  });

  test("the default fraction does not compact a short GPT-5.5 session", async () => {
    const result = await runAutoCompactionCase({
      model: "gpt-5.5",
      contextTokens: 41_800,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(1);
    expect(result.session?.provider_session_id).toBe("provider-thread-before-auto");
  });

  // Regression for the 51.2k-on-1M production bug: a stale AGENT_AUTO_COMPACT_TOKENS
  // env cap used to shrink the model-aware threshold to ~51,200 tokens. The cap is
  // retired, so a ~1M-window session at that usage must not compact.
  test("a 1M-window model at ~51.2k tokens does not auto-compact", async () => {
    const result = await runAutoCompactionCase({
      model: "claude-fable-5",
      contextTokens: 51_200,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(1);
  });

  test("switching from a large-window model to Haiku uses the current model threshold", async () => {
    const result = await runAutoCompactionCase({
      model: "claude-haiku-4-5",
      contextTokens: 180_000,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(1);
    expect(result.boundaries).toHaveLength(1);
  });

  test("switching from a small-window model to GPT-5.5 avoids an early compaction", async () => {
    const result = await runAutoCompactionCase({
      model: "gpt-5.5",
      contextTokens: 180_000,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(0);
    expect(result.boundaries).toHaveLength(0);
  });

  test("a fresh context observation overrides the cold-cache usage sum", async () => {
    // The prod 2026-08-05 regression: hour-gapped Haiku turns re-created the
    // prompt cache each time, so the summed proxy said 533k while the real
    // context was 33k — and the session compacted at 33k.
    const result = await runAutoCompactionCase({
      model: "claude-haiku-4-5",
      billedUsage: { inputTokens: 6_619, outputTokens: 10_418, cacheCreationInputTokens: 516_437 },
      contextTokens: 33_100,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(1);
  });

  test("an Opus 5.5 chat at 179k is not compacted because its usage sum passed 900k", async () => {
    // The 2026-10-07 report: "Usage budget 2.0M crossed the 900.0k threshold of
    // a 1.0M window on claude-opus-5-5" on a transcript the receipt sized at
    // ≈178.8k. The window was right; the summed proxy re-counted the cached
    // prefix on every cold turn.
    const result = await runAutoCompactionCase({
      model: "claude-opus-5-5",
      billedUsage: { inputTokens: 40_000, outputTokens: 160_000, cacheCreationInputTokens: 1_800_000 },
      contextTokens: 178_800,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(1);
  });

  // Cursor reports no per-request usage, so its sessions carry no observation;
  // the stored transcript sizes them instead of the billed usage.
  test("a session without an observation compacts on its transcript estimate", async () => {
    const full = await runAutoCompactionCase({
      provider: "cursor",
      model: "cursor/composer-2.5",
      contextTokens: null,
      transcriptChars: 4 * 185_000,
      autoCompactWindowFraction: 0.9,
    });
    expect(full.summaryCalls).toBe(1);
    expect(full.telemetry[0]).toMatchObject({
      fields: { context_source: "transcript_estimate", effective_threshold_tokens: 180_000 },
    });

    const short = await runAutoCompactionCase({
      provider: "cursor",
      model: "cursor/composer-2.5",
      contextTokens: null,
      transcriptChars: 4 * 20_000,
      billedUsage: { inputTokens: 900_000, outputTokens: 900_000, cacheCreationInputTokens: 900_000 },
      autoCompactWindowFraction: 0.9,
    });
    expect(short.summaryCalls).toBe(0);
  });

  test("a fresh context observation compacts a genuinely full context despite a small usage sum", async () => {
    const result = await runAutoCompactionCase({
      model: "claude-haiku-4-5",
      billedUsage: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0 },
      contextTokens: 180_000,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(1);
    expect(result.boundaries).toHaveLength(1);
  });

  test("an unknown model uses the conservative fallback threshold", async () => {
    const result = await runAutoCompactionCase({
      model: "future-provider-model",
      contextTokens: 180_000,
      autoCompactWindowFraction: 0.9,
    });

    expect(result.summaryCalls).toBe(1);
    expect(result.boundaries).toHaveLength(1);
    expect(result.telemetry[0]).toMatchObject({
      fields: {
        model: "future-provider-model",
        context_window_tokens: 200_000,
        context_window_fallback: true,
        window_fraction: 0.9,
        effective_threshold_tokens: 180_000,
        context_tokens: 180_000,
        context_source: "observed",
      },
    });
  });

  test("a zero fraction disables auto-compaction", async () => {
    const result = await runAutoCompactionCase({
      model: "claude-haiku-4-5",
      contextTokens: 200_000,
      autoCompactWindowFraction: 0,
    });

    expect(result.summaryCalls).toBe(0);
    expect(result.boundaries).toHaveLength(0);
  });

  test("auto ownership loss publishes nothing and preserves the old provider session", async () => {
    const result = await runAutoCompactionCase({ dbStatus: "idle" });
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.session).toEqual({
      status: "idle",
      provider_session_id: "provider-thread-before-auto",
      compaction_claim_token: null,
      request_id: null,
    });
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "auto", outcome: "lost_claim", reason: "lost_claim" },
    });
  });

  test("auto transaction rollback publishes nothing, retains resume state, and redacts the thrown error", async () => {
    const result = await runAutoCompactionCase({ failFinalizeAt: "provider_reset" });
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.session).toEqual({
      status: "running",
      provider_session_id: "provider-thread-before-auto",
      compaction_claim_token: null,
      request_id: null,
    });
    expect(result.providerPrompts[0]).not.toContain("SECRET_RECAP");
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "auto", outcome: "rollback", reason: "transaction_rollback" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_FINALIZE_ERROR");
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_RECAP");
  });

  test("auto BEGIN failure is unavailable, not rollback, and continues with the old provider session", async () => {
    const result = await runAutoCompactionCase({ failFinalizeAt: "begin" });
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.session?.provider_session_id).toBe("provider-thread-before-auto");
    expect(result.providerPrompts).toHaveLength(1);
    expect(result.providerPrompts[0]).not.toContain("SECRET_RECAP");
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "auto", outcome: "failed", reason: "finalize_unavailable" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_BEGIN_ERROR");
  });

  test("auto summary failure is not mislabeled as rollback and remains redacted", async () => {
    const result = await runAutoCompactionCase({
      summarize: async () => {
        throw new Error("SECRET_SUMMARY_ERROR");
      },
    });
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.session?.provider_session_id).toBe("provider-thread-before-auto");
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "auto", outcome: "failed", reason: "summary_failed" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_SUMMARY_ERROR");
  });

  test("auto live publish failure keeps committed truth and the recap seed", async () => {
    const result = await runAutoCompactionCase({ throwOnBoundaryPublish: true });
    expect(result.compactPublished).toHaveLength(1);
    expect(result.boundaries).toHaveLength(1);
    expect(result.session?.provider_session_id).toBeNull();
    expect(result.providerPrompts[0]).toContain("SECRET_RECAP");
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "auto", outcome: "committed", reason: "publish_failed" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_PUBLISH_ERROR");
  });

  test("auto summary that adopts a mid-flight request reports the durable deferred trigger", async () => {
    const result = await runAutoCompactionCase({ scheduleDuringSummary: true });
    expect(result.summaryCalls).toBe(1);
    expect(result.compactPublished[0]?.content).toMatchObject({
      type: "compact_boundary",
      trigger: "deferred",
      requestId: result.deferredRequestId,
    });
    expect(result.session?.request_id).toBeNull();
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "committed", reason: null },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain(result.deferredRequestId);
  });

  test("deferred compaction commits before provider acquisition and seeds all provider runtimes exactly once", async () => {
    for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
      const result = await runAutoCompactionCase({ trigger: "deferred", provider });
      const defaultModel = DEFAULT_MODEL_BY_PROVIDER[provider];
      const thresholdTokens = autoCompactThresholdTokens(defaultModel, 0.000001);
      expect(result.order.slice(0, 3)).toEqual(["commit", "publish", "provider"]);
      expect(result.summaryCalls).toBe(1);
      expect(result.compactPublished).toHaveLength(1);
      expect(result.boundaries).toHaveLength(1);
      expect(result.compactPublished[0]?.content).toEqual({
        type: "compact_boundary",
        summary: "SECRET_RECAP",
        compactedThroughSeq: 2,
        trigger: "deferred",
        requestId: result.deferredRequestId,
        metrics: {
          ...(thresholdTokens > 0 ? { thresholdTokens } : {}),
          contextWindowTokens: contextWindowTokensForModel(defaultModel),
          model: defaultModel,
        },
      });
      expect(result.session).toEqual({
        status: "running",
        provider_session_id: null,
        compaction_claim_token: null,
        request_id: null,
      });
      expect(result.providerPrompts[0]).toContain("SECRET_RECAP");
      expect(result.telemetry).toHaveLength(1);
      expect(result.telemetry[0]).toMatchObject({
        message: "context-compaction outcome",
        fields: { trigger: "deferred", outcome: "committed", reason: null },
      });
      expect(JSON.stringify(result.telemetry)).not.toContain(result.deferredRequestId);
      expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_RECAP");
    }
  });

  test("deferred terminal no-op clears the request, publishes the exact typed error, and continues the turn", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      messageCount: 5,
    });
    expect(result.summaryCalls).toBe(0);
    expect(result.compactPublished).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errorPublished).toHaveLength(1);
    const persistedError = result.errors[0];
    if (!persistedError) throw new Error("persisted deferred error missing");
    expect(result.errorPublished[0] as unknown).toEqual({
      ...persistedError,
      seq: Number(persistedError.seq),
    });
    expect(result.errorPublished[0]?.content).toEqual({
      type: "error",
      message: "Scheduled context compaction no longer has enough history; the turn continued.",
      recoverable: true,
      code: "context_compaction_failed",
      requestId: result.deferredRequestId,
      reason: "not_enough_messages",
      turnContinued: true,
    });
    expect(result.session?.request_id).toBeNull();
    expect(result.session?.provider_session_id).toBe("provider-thread-before-auto");
    expect(result.providerPrompts).toHaveLength(1);
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "terminal_failure", reason: "not_enough_messages" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain(result.deferredRequestId);
  });

  test("deferred cancellation during summary loses the exact claim and suppresses auto for the turn", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      cancelDuringSummary: true,
    });
    expect(result.summaryCalls).toBe(1);
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(result.session?.request_id).toBeNull();
    expect(result.session?.provider_session_id).toBe("provider-thread-before-auto");
    expect(result.providerPrompts).toHaveLength(1);
    expect(result.telemetry).toHaveLength(1);
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "lost_claim", reason: "claim_lost" },
    });
  });

  test("stop during deferred summary leaves the session interrupted without a boundary or provider acquisition", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      interruptDuringSummary: true,
    });
    expect(result.summaryCalls).toBe(1);
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.session).toMatchObject({
      status: "interrupted",
      provider_session_id: "provider-thread-before-auto",
      request_id: result.deferredRequestId,
    });
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "lost_claim", reason: "turn_interrupted" },
    });
    expect(result.interruptWasRegistered).toBe(true);
  });

  test("stop during automatic transcript loading settles interruption once before acknowledging the job", async () => {
    const result = await runAutoCompactionCase({ interruptDuringLoad: true });
    expect(result.interruptWasRegistered).toBe(true);
    expect([result.summaryCalls, result.order, result.boundaries, result.providerPrompts]).toEqual([0, [], [], []]);
    expect(result.session).toMatchObject({ status: "interrupted", provider_session_id: "provider-thread-before-auto" });
    expect(result.statusHistory).toEqual(["running", "interrupted"]);
    expect(result.terminalLifecycles).toHaveLength(1);
    expect(result.terminalLifecycles[0]?.content).toMatchObject({ type: "lifecycle", status: "interrupted" });
    expect(result.queue.acked).toHaveLength(1);
  });

  test("stop during deferred summary failure publishes no terminal event and never acquires a provider", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      interruptDuringSummary: true,
      summarize: async () => {
        throw new Error("SECRET_SUMMARY_ERROR");
      },
    });
    expect(result.summaryCalls).toBe(1);
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(result.errorPublished).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.session).toMatchObject({
      status: "interrupted",
      provider_session_id: "provider-thread-before-auto",
      request_id: result.deferredRequestId,
    });
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "lost_claim", reason: "turn_interrupted" },
    });
    expect(result.interruptWasRegistered).toBe(true);
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_SUMMARY_ERROR");
  });

  test("stop after deferred commit but before recap reload prevents provider acquisition", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      interruptAfterCommit: true,
    });
    expect(result.interruptWasRegistered).toBe(true);
    expect(result.order).toEqual(["commit", "publish"]);
    expect(result.compactPublished).toHaveLength(1);
    expect(result.boundaries).toHaveLength(1);
    expect(result.errors).toHaveLength(0);
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.session).toMatchObject({
      status: "interrupted",
      provider_session_id: null,
      request_id: null,
    });
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "committed", reason: null },
    });
  });

  test("deferred finalization rollback keeps the token retryable and nacks without provider acquisition", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      failFinalizeAt: "provider_reset",
    });
    expect(result.summaryCalls).toBe(1);
    expect(result.compactPublished).toHaveLength(0);
    expect(result.boundaries).toHaveLength(0);
    expect(result.session?.request_id).toBe(result.deferredRequestId);
    expect(result.session?.provider_session_id).toBe("provider-thread-before-auto");
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.queue.acked).toHaveLength(0);
    expect(result.queue.nacked).toHaveLength(1);
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "rollback", reason: "transaction_rollback" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain("SECRET_FINALIZE_ERROR");
    expect(JSON.stringify(result.telemetry)).not.toContain(result.deferredRequestId);
  });

  test("archived deferred request becomes a durable expiry without running a provider", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      dbStatus: "archived",
      workerStatus: "archived",
    });
    expect(result.summaryCalls).toBe(0);
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.session?.request_id).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(result.errorPublished).toHaveLength(1);
    expect(result.errorPublished[0]?.content).toEqual({
      type: "error",
      message: "Scheduled context compaction expired because the conversation was archived.",
      recoverable: true,
      code: "context_compaction_expired",
      requestId: result.deferredRequestId,
      reason: "session_archived",
      turnContinued: false,
    });
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "expired", reason: "session_archived" },
    });
    expect(JSON.stringify(result.telemetry)).not.toContain(result.deferredRequestId);
  });

  test("runaway transition atomically archives and expires a pending deferred request", async () => {
    const result = await runAutoCompactionCase({
      trigger: "deferred",
      failureCount: 3,
      maxConsecutiveTurnFailures: 3,
    });
    expect(result.summaryCalls).toBe(0);
    expect(result.providerPrompts).toHaveLength(0);
    expect(result.session).toMatchObject({
      status: "archived",
      provider_session_id: "provider-thread-before-auto",
      request_id: null,
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.content).toMatchObject({
      type: "error",
      code: "context_compaction_expired",
      requestId: result.deferredRequestId,
      reason: "session_archived",
      turnContinued: false,
    });
    expect(result.errorPublished.some((event) => event.content.type === "error" && "code" in event.content)).toBe(true);
    expect(result.telemetry[0]).toMatchObject({
      message: "context-compaction outcome",
      fields: { trigger: "deferred", outcome: "expired", reason: "session_archived" },
    });
  });
});
