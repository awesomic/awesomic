/**
 * A turn admitted with $X of balance stops once it has spent $X, whatever the
 * provider. Codex reports usage only when its CLI exits, so its mid-turn spend
 * is what the host broker recorded for the turn's inferences. Kept focused so
 * this contract runs independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentProvider } from "../../agent/providers/provider.ts";
import type { ProviderAuthSelectionRow } from "../../integrations/provider-subscription-store.ts";
import type { AgentWorkerDeps } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import { BROKERED_TURN_SPEND_POLL_MS } from "../turn-spend-meter.ts";
import {
  agentWorkerArtifactsRoot,
  createAgentWorker,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  TEAM_ID,
  USER_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

const BALANCE_AT_TURN_START_USD = 2;
const BROKER_OBSERVED_USD = 2.5;
/** Longer than one broker poll interval, so only a budget pause ends the turn early. */
const PROVIDER_GIVES_UP_MS = BROKERED_TURN_SPEND_POLL_MS * 2;

/** A provider that, like the Codex CLI, reports nothing until it is stopped. */
function silentUntilInterrupted(id: AgentProvider["id"]) {
  let interrupted = false;
  let started = false;
  const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
  const provider: AgentProvider = {
    id,
    run() {
      started = true;
      async function* events() {
        yield { type: "session.started" as const, provider: id, providerSessionId: `${id}-thread` };
        await Promise.race([stopped, Bun.sleep(PROVIDER_GIVES_UP_MS)]);
        yield { type: "session.completed" as const };
      }
      return {
        events: events(),
        async interrupt() {
          interrupted = true;
          stop();
        },
      };
    },
  };
  return { provider, hasStarted: () => started, wasInterrupted: () => interrupted };
}

/** The broker records the inference only once the provider is actually running. */
function poolWithBrokerSpend(brokerReads: { count: number }, providerRunning: () => boolean): AgentWorkerDeps["pool"] {
  return {
    async query(sql: string) {
      if (sql.includes("FROM sandbox_llm_usage")) {
        brokerReads.count += 1;
        return {
          rows: providerRunning()
            ? [{ attempt_id: "attempt-1", provider: "openai", cost_usd: String(BROKER_OBSERVED_USD) }]
            : [],
        };
      }
      if (sql.includes("FROM tasks") && sql.includes("WHERE id = $1")) {
        return {
          rows: [
            {
              sandbox_name: null,
              use_sandbox: false,
              team_id: TEAM_ID,
              created_by: USER_ID,
              project_id: null,
              workspace_model_enabled: false,
              is_test: false,
            },
          ],
        };
      }
      return { rows: [] };
    },
  } as never;
}

const noSessionCeiling: NonNullable<AgentWorkerDeps["sessionBudgetGuard"]> = {
  async getState() {
    return { spentUsd: 0, budgetUsd: null, remainingUsd: null, paused: false };
  },
  async bump() {
    throw new Error("not used");
  },
  async recordEstimatedSpend() {
    throw new Error("not used");
  },
};

describe("a running turn is bounded by the payer's balance at turn start", () => {
  test("a Studio-funded Codex turn pauses for budget once broker-observed spend passes the balance", async () => {
    const s = fakeStore("codex");
    const q = fakeQueue();
    const brokerReads = { count: 0 };
    const budgetDecisions: string[] = [];
    const codex = silentUntilInterrupted("codex");
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: fakeBus().bus,
      resolvePrompt: async () => "spend more than the balance",
      providerRegistry: { select: () => codex.provider },
      checkQuota: async () => ({ allowed: true, remainingUsd: BALANCE_AT_TURN_START_USD }),
      sessionBudgetGuard: noSessionCeiling,
      requestBudgetDecision: async (input) => {
        budgetDecisions.push(input.sessionId);
        await s.store.setStatus(input.sessionId, "awaiting_user");
      },
      pool: poolWithBrokerSpend(brokerReads, codex.hasStarted),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, PROVIDER_GIVES_UP_MS * 2);
    await worker.stop();

    expect(brokerReads.count).toBeGreaterThan(1);
    expect(codex.wasInterrupted()).toBe(true);
    expect(s.statusHistory).toEqual(["running", "interrupted", "awaiting_user"]);
    expect(budgetDecisions).toEqual([SESSION_ID]);
  }, 30_000);

  test("a personal-subscription turn is not bounded by the Studio balance", async () => {
    const s = fakeStore("claude");
    const q = fakeQueue();
    const brokerReads = { count: 0 };
    const selection: ProviderAuthSelectionRow = {
      id: "10000000-0000-4000-8000-000000000041",
      agent_session_id: SESSION_ID,
      message_id: MESSAGE_ID,
      provider: "claude",
      auth_source: "user_subscription",
      actor_user_id_snapshot: USER_ID,
      account_id_snapshot: "20000000-0000-4000-8000-000000000042",
      account_label_snapshot: "Personal Claude",
      auth_epoch_snapshot: "30000000-0000-4000-8000-000000000043",
      funding_source: "personal_subscription",
      selection_reason: null,
      created_at: new Date().toISOString(),
    };
    const claude = silentUntilInterrupted("claude");
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: fakeBus().bus,
      resolvePrompt: async () => "my own subscription pays",
      providerRegistry: { select: () => claude.provider },
      providerAuthRuntime: {
        resolveSelection: async () => ({
          enabled: true,
          selection,
          actorUserId: USER_ID,
          resetProviderContinuity: false,
        }),
        materialize: async () => ({
          source: "user_subscription",
          providerAuth: {
            source: "user_subscription",
            provider: "claude",
            providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-personal-token" },
            redactionValues: ["synthetic-personal-token"],
          },
          prepared: { accountId: selection.account_id_snapshot },
          credentialLease: {
            authHome: join(agentWorkerArtifactsRoot(), "personal-auth"),
            scrubProviderTranscripts: async () => undefined,
          },
          lockLease: null,
          killSwitchTimer: null,
          runtimeKind: "host",
          runtimeServerId: null,
          pendingOutcomeCode: null,
        }),
        finalize: async () => ({}),
      } as never,
      hostPersonalAuthSingleWorkerAttested: true,
      checkQuota: async () => ({ allowed: true, remainingUsd: BALANCE_AT_TURN_START_USD }),
      sessionBudgetGuard: noSessionCeiling,
      requestBudgetDecision: async () => {
        throw new Error("a personal-subscription turn must not pause for the Studio balance");
      },
      pool: poolWithBrokerSpend(brokerReads, () => true),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, PROVIDER_GIVES_UP_MS * 2);
    await worker.stop();

    expect(brokerReads.count).toBe(0);
    expect(claude.wasInterrupted()).toBe(false);
    expect(s.statusHistory.at(-1)).toBe("idle");
  }, 30_000);

  test("a free trial's turn stops at today's allowance with a refill notice, and asks nothing", async () => {
    const s = fakeStore("codex");
    const q = fakeQueue();
    const brokerReads = { count: 0 };
    const refillsAt = new Date("2026-10-29T14:30:00.000Z");
    const codex = silentUntilInterrupted("codex");
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: fakeBus().bus,
      resolvePrompt: async () => "spend more than today's trial allowance",
      providerRegistry: { select: () => codex.provider },
      checkQuota: async () => ({ allowed: true, remainingUsd: BALANCE_AT_TURN_START_USD, trial: { refillsAt } }),
      sessionBudgetGuard: noSessionCeiling,
      requestBudgetDecision: async () => {
        throw new Error("a trial stop must not ask the budget question");
      },
      pool: poolWithBrokerSpend(brokerReads, codex.hasStarted),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, PROVIDER_GIVES_UP_MS * 2);
    await worker.stop();

    expect(codex.wasInterrupted()).toBe(true);
    expect(s.statusHistory).toEqual(["running", "idle"]);
    const trialStops = s.messages.flatMap((m) =>
      m.content.type === "lifecycle" && m.content.trial_stop ? [m.content.trial_stop] : [],
    );
    expect(trialStops).toEqual([{ reason: "trial_daily_used", refills_at: refillsAt.toISOString() }]);
  }, 30_000);
});
