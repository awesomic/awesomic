import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type {
  AgentSessionStore,
  TerminalBundleSettlementInput,
  TerminalBundleSettlementReceipt,
} from "@/agent/session.ts";
import type { PushTerminalTransition } from "@/agent/session-finalize.ts";
import type { PgPool } from "@/db/pool.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import {
  SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX,
  SandboxPersistentReplacementError,
} from "@/sandbox/backend.ts";
import { SandboxUnavailableError } from "@/sandbox/lifecycle.ts";
import type { AgentEventEnvelope, AgentSessionStatus } from "@/shared/types/events.ts";
import { createCrashTerminalTransitionHandler } from "../agent-crash-terminal-transition.ts";
import {
  FINAL_ATTEMPT_ERROR_MESSAGE,
  settleTurnTerminally,
  type WorkerTerminalSettlementContext,
} from "../terminal-session-settlement.ts";
import { TurnSettlementAckUnsafeError, type TurnSettlementTransaction } from "../turn-settlement-store.ts";
import type { QueueJob } from "../types.ts";

function finalJob(): QueueJob {
  return {
    payload: { sessionId: "session-a", taskId: "task-a", messageId: "message-a" },
  } as unknown as QueueJob;
}

function transition(): Extract<PushTerminalTransition, { flipped: true }> {
  return {
    flipped: true,
    taskId: "task-a",
    sessionId: "session-a",
    outcome: "failed",
    sequence: 1n,
    transitionKey: "stable-transition",
    settlementActivityAt: new Date("2026-08-19T12:00:00.000Z"),
  };
}

function workerContext(
  store: AgentSessionStore,
  overrides: Partial<Omit<WorkerTerminalSettlementContext, "owner" | "store" | "recordActivation">> = {},
): WorkerTerminalSettlementContext {
  if (!store.settleTerminalBundle) {
    store.settleTerminalBundle = async (input) => {
      const pushTransition =
        input.pushOutcome && store.finalizePushTerminalTransition
          ? await store.finalizePushTerminalTransition(input.sessionId, input.taskId, input.pushOutcome, {
              providerObservation: input.providerObservation,
            })
          : { flipped: false as const };
      const ownsTerminalSettlement = input.pushOutcome
        ? pushTransition.flipped
        : store.finalizeWithTask
          ? (
              await store.finalizeWithTask(input.sessionId, input.taskId, input.status, {
                onlyIfInFlight: input.onlyIfInFlight,
                providerObservation: input.providerObservation,
              })
            ).flipped
          : true;
      return {
        durable: true as const,
        ownsTerminalSettlement,
        effectiveTerminalStatus: ownsTerminalSettlement ? input.status : null,
        messages: input.messages.map((message, index) => ({
          inserted: true,
          envelope: { ...message, id: `terminal-${index}`, seq: index + 1 } as AgentEventEnvelope,
        })),
        pushTransition,
        turnOutcomeRecorded: input.turnOutcome !== undefined,
      };
    };
  }
  return {
    owner: "worker",
    recordActivation: null,
    store,
    log: { warn: () => undefined, error: () => undefined },
    ...overrides,
  };
}

describe("terminal session settlement", () => {
  test("persists trial expiration in the terminal lifecycle", async () => {
    let bundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const refill = new Date("2026-11-03T00:00:00.000Z");
    const ends = new Date("2026-11-04T00:00:00.000Z");
    const context = workerContext({
      settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
        bundle = input;
        return {
          durable: true,
          ownsTerminalSettlement: true,
          effectiveTerminalStatus: "idle",
          messages: [],
          pushTransition: { flipped: false },
          turnOutcomeRecorded: false,
        };
      },
    } as unknown as AgentSessionStore);

    await settleTurnTerminally(context, {
      kind: "live_turn",
      activationUserId: null,
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      status: "idle",
      pushOutcome: null,
      operationalFailure: false,
      sawPersistedFailureEvent: false,
      failureMessage: null,
      interrupted: false,
      failed: false,
      needsWork: false,
      budgetStopped: false,
      trialStopRefillsAt: refill,
      trialStopEndsAt: ends,
      markTurnOutcomeRecorded: () => undefined,
      markBudgetPauseFinalized: () => undefined,
      requestBudgetDecision: async () => undefined,
    });

    expect(bundle?.messages).toContainEqual(
      expect.objectContaining({
        idempotencyKey: "terminal-lifecycle:idle",
        content: expect.objectContaining({
          type: "lifecycle",
          status: "idle",
          trial_stop: {
            reason: "trial_daily_used",
            refills_at: refill.toISOString(),
            ends_at: ends.toISOString(),
          },
        }),
      }),
    );
  });

  test("exports one terminal command and keeps status primitives private", () => {
    const source = readFileSync(new URL("../terminal-session-settlement.ts", import.meta.url), "utf8");
    expect(source.match(/export (?:async )?function [A-Za-z0-9_]+/g)).toEqual([
      "export async function transitionTurnNonterminally",
      "export async function settleTurnTerminally",
    ]);
    expect(source).not.toMatch(/export (?:async )?function (?:finalize|settleLive|settleFinal)/);
  });

  test("preserves pre-provider operational failure order behind one terminal command", async () => {
    const order: string[] = [];
    const store = {
      setStatus: async () => order.push("status"),
      settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
        order.push("transaction");
        expect(input).toMatchObject({
          sessionId: "session-a",
          taskId: "task-a",
          turnId: "turn-a",
          status: "error",
          messages: [
            {
              idempotencyKey: "terminal-error",
              message_type: "error",
              content: {
                type: "error",
                message: "sandbox stopped",
                cause_code: "provider_setup_failed",
                recoverable: true,
              },
            },
            {
              idempotencyKey: "terminal-lifecycle:error",
              message_type: "lifecycle",
              content: { type: "lifecycle", status: "error" },
            },
          ],
        });
        return {
          durable: true as const,
          ownsTerminalSettlement: true,
          effectiveTerminalStatus: "error",
          messages: [],
          pushTransition: { flipped: false as const },
          turnOutcomeRecorded: false,
        };
      },
    } as unknown as AgentSessionStore;

    await settleTurnTerminally(
      {
        owner: "worker",
        recordActivation: null,
        store,
        syncTaskStatus: async () => {
          order.push("task-sync");
        },
        log: { warn: () => undefined, error: () => undefined },
      },
      {
        kind: "pre_provider_abort",
        sessionId: "session-a",
        taskId: "task-a",
        turnId: "turn-a",
        error: { message: "sandbox stopped", causeCode: "provider_setup_failed" },
      },
    );

    expect(order).toEqual(["transaction", "task-sync"]);
  });

  test("keeps budget pause lifecycle-first and marks it before requesting the decision", async () => {
    const order: string[] = [];
    let marked = false;
    let bundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const context = workerContext(
      {
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          bundle = input;
          order.push("transaction");
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "interrupted",
            messages: [],
            pushTransition: { flipped: false },
            turnOutcomeRecorded: false,
          };
        },
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          order.push("task-sync");
        },
      },
    );
    await settleTurnTerminally(context, {
      kind: "budget_pause",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      markBudgetPauseFinalized: () => {
        marked = true;
        order.push("marked");
      },
      requestBudgetDecision: async () => {
        expect(marked).toBe(true);
        order.push("decision");
      },
    });
    expect(order).toEqual(["transaction", "task-sync", "marked", "decision"]);
    expect(bundle).toMatchObject({
      turnId: "turn-a",
      status: "interrupted",
      messages: [
        {
          idempotencyKey: "terminal-lifecycle:interrupted",
          content: { type: "lifecycle", status: "interrupted" },
        },
      ],
    });
  });

  test("an ACK-safe terminal loser cannot sync or request budget work for another owner", async () => {
    const effects: string[] = [];
    const context = workerContext(
      {
        settleTerminalBundle: async () => ({
          durable: true,
          ownsTerminalSettlement: false,
          messages: [],
          pushTransition: { flipped: false },
          turnOutcomeRecorded: false,
        }),
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          effects.push("task-sync");
        },
      },
    );

    const result = await settleTurnTerminally(context, {
      kind: "budget_pause",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "stale-turn",
      markBudgetPauseFinalized: () => effects.push("marked"),
      requestBudgetDecision: async () => {
        effects.push("decision");
      },
    });

    expect(result).toMatchObject({
      ackSafe: true,
      ownsTerminalSettlement: false,
      replaysTerminalSettlement: false,
    });
    expect(effects).toEqual([]);
  });

  test("an exact budget replay retries only its idempotent decision work", async () => {
    const effects: string[] = [];
    const context = workerContext(
      {
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => ({
          durable: true,
          ownsTerminalSettlement: false,
          messages: input.messages.map((message, index) => ({
            inserted: false,
            envelope: { ...message, id: `existing-${index}`, seq: index + 1 } as AgentEventEnvelope,
          })),
          pushTransition: { flipped: false },
          turnOutcomeRecorded: false,
        }),
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          effects.push("task-sync");
        },
      },
    );

    const result = await settleTurnTerminally(context, {
      kind: "budget_pause",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      markBudgetPauseFinalized: () => effects.push("marked"),
      requestBudgetDecision: async () => {
        effects.push("decision");
      },
    });

    expect(result).toMatchObject({
      ackSafe: true,
      ownsTerminalSettlement: false,
      replaysTerminalSettlement: true,
    });
    expect(effects).toEqual(["marked", "decision"]);
  });

  test("ACK-safe non-owners never mirror terminal status outside the transaction", async () => {
    const synced: string[] = [];
    const context = workerContext(
      {
        settleTerminalBundle: async () => ({
          durable: true,
          ownsTerminalSettlement: false,
          messages: [],
          pushTransition: { flipped: false },
          turnOutcomeRecorded: false,
        }),
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async ({ sessionStatus }) => {
          synced.push(sessionStatus);
        },
      },
    );

    await settleTurnTerminally(context, {
      kind: "pre_provider_abort",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "stale-pre-provider",
      error: { message: "stale" },
    });
    await settleTurnTerminally(context, {
      kind: "unsafe_replay",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "stale-unsafe-replay",
      message: "stale",
    });
    await settleTurnTerminally(context, {
      kind: "contention_cancel",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "stale-contention-cancel",
    });
    await settleTurnTerminally(context, {
      kind: "contention_queue_failure",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "stale-contention-failure",
      message: "stale",
      providerError: new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit),
    });

    expect(synced).toEqual([]);
  });

  test("commits the runaway bundle before publication and deferred-expiry cleanup", async () => {
    const order: string[] = [];
    const envelopes = [{ message_type: "error" }, { message_type: "lifecycle" }] as unknown as AgentEventEnvelope[];
    let bundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const context = workerContext(
      {
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          bundle = input;
          order.push("transaction");
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "archived",
            messages: input.messages.map((message, index) => ({
              inserted: true,
              envelope: { ...message, id: `message-${index}`, seq: index + 1 } as AgentEventEnvelope,
            })),
            pushTransition: { flipped: false },
            turnOutcomeRecorded: false,
          };
        },
      } as unknown as AgentSessionStore,
      {
        publishEnvelope: (envelope) => order.push(`publish:${envelope.message_type}`),
      },
    );
    await settleTurnTerminally(context, {
      kind: "runaway_archive",
      sessionId: "session-a",
      taskId: "task-a",
      claimFence: { statuses: ["error"], claimNonce: null },
      turnId: "turn-a",
      archiveDeferredCompaction: async () => {
        order.push("deferred-expiry");
      },
      buildEnvelopes: async () => {
        order.push("build");
        return envelopes;
      },
    });
    expect(order).toEqual(["build", "transaction", "publish:error", "publish:lifecycle", "deferred-expiry"]);
    expect(bundle).toMatchObject({
      turnId: "turn-a",
      status: "archived",
      messages: [{ idempotencyKey: "runaway-error" }, { idempotencyKey: "runaway-lifecycle" }],
    });
  });

  test("a runaway loser cannot expire compaction owned by another turn", async () => {
    const effects: string[] = [];
    const context = workerContext({
      settleTerminalBundle: async () => ({
        durable: true,
        ownsTerminalSettlement: false,
        messages: [],
        pushTransition: { flipped: false },
        turnOutcomeRecorded: false,
      }),
    } as unknown as AgentSessionStore);

    await settleTurnTerminally(context, {
      kind: "runaway_archive",
      sessionId: "session-a",
      taskId: "task-a",
      claimFence: { statuses: ["error"], claimNonce: null },
      turnId: "stale-runaway",
      archiveDeferredCompaction: async () => {
        effects.push("deferred-expiry");
      },
      buildEnvelopes: async () => [{ message_type: "lifecycle" }] as unknown as AgentEventEnvelope[],
    });

    expect(effects).toEqual([]);
  });

  test("commits the complete live failure bundle and streak effect before post-commit hooks", async () => {
    const order: string[] = [];
    let outcomeRecorded = false;
    let budgetFinalized = false;
    let bundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const context = workerContext(
      {
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          bundle = input;
          order.push("transaction");
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "error",
            messages: [],
            pushTransition: transition(),
            turnOutcomeRecorded: true,
          };
        },
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          order.push("task-sync");
        },
      },
    );

    await settleTurnTerminally(context, {
      kind: "live_turn",
      activationUserId: null,
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      status: "error",
      pushOutcome: "failed",
      operationalFailure: true,
      sawPersistedFailureEvent: false,
      failureMessage: "provider stopped",
      failureCause: "provider_process_exit",
      interrupted: false,
      failed: true,
      needsWork: false,
      budgetStopped: true,
      markTurnOutcomeRecorded: (recorded) => {
        outcomeRecorded = recorded;
      },
      markBudgetPauseFinalized: () => {
        budgetFinalized = true;
      },
      requestBudgetDecision: async () => {
        order.push("budget-decision");
      },
      onTurnSettled: async () => {
        order.push("settled-hook");
      },
    });

    expect(order).toEqual(["transaction", "task-sync", "budget-decision", "settled-hook"]);
    expect({ outcomeRecorded, budgetFinalized }).toEqual({ outcomeRecorded: true, budgetFinalized: true });
    expect(bundle).toMatchObject({
      turnId: "turn-a",
      status: "error",
      pushOutcome: "failed",
      turnOutcome: { failed: true },
      messages: [
        {
          idempotencyKey: "terminal-error",
          content: { message: "provider stopped", cause_code: "provider_process_exit" },
        },
        {
          idempotencyKey: "terminal-lifecycle:error",
          content: { type: "lifecycle", status: "error", failure_streak: "continued" },
        },
      ],
    });
  });

  test.each([
    "claude",
    "codex",
  ] as const)("uses one terminal lifecycle for a typed personal %s provider failure", async (provider) => {
    let bundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const providerError = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    const selection = {
      auth_source: "user_subscription",
      provider,
    } as ProviderAuthSelectionRow;
    const context = workerContext({
      settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
        bundle = input;
        return {
          durable: true,
          ownsTerminalSettlement: true,
          effectiveTerminalStatus: "error",
          messages: [],
          pushTransition: { flipped: false },
          turnOutcomeRecorded: true,
        };
      },
    } as unknown as AgentSessionStore);

    await settleTurnTerminally(context, {
      kind: "live_turn",
      activationUserId: null,
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      status: "error",
      pushOutcome: null,
      operationalFailure: true,
      sawPersistedFailureEvent: false,
      failureMessage: providerError.message,
      interrupted: false,
      failed: true,
      needsWork: false,
      providerAuthError: providerError,
      providerAuthSelection: selection,
      budgetStopped: false,
      markTurnOutcomeRecorded: () => undefined,
      markBudgetPauseFinalized: () => undefined,
      requestBudgetDecision: async () => undefined,
    });

    expect(bundle).toMatchObject({
      turnId: "turn-a",
      status: "error",
      messages: [
        {
          idempotencyKey: "terminal-lifecycle:error",
          content: {
            type: "lifecycle",
            status: "error",
            error_code: providerError.code,
            auth_source: "user_subscription",
            provider,
          },
        },
      ],
    });
    // A personal limit is not a runaway: the limit row is written, the streak does not move.
    expect(bundle?.turnOutcome).toBeUndefined();
    expect(bundle?.messages[0]?.content).not.toHaveProperty("failure_streak");
  });

  test("does not duplicate an interrupted personal provider limit after its lifecycle is durable", async () => {
    const order: string[] = [];
    let outcomeRecorded: boolean | undefined;
    const providerError = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    const context = workerContext(
      {
        finalizeWithTask: async () => ({ flipped: true }),
      } as unknown as AgentSessionStore,
      {},
    );

    await settleTurnTerminally(context, {
      kind: "live_turn",
      activationUserId: null,
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      status: "interrupted",
      pushOutcome: null,
      operationalFailure: true,
      sawPersistedFailureEvent: false,
      failureMessage: providerError.message,
      interrupted: true,
      failed: true,
      needsWork: false,
      providerAuthError: providerError,
      providerAuthSelection: { auth_source: "user_subscription", provider: "codex" } as ProviderAuthSelectionRow,
      budgetStopped: false,
      markTurnOutcomeRecorded: (recorded) => {
        outcomeRecorded = recorded;
      },
      markBudgetPauseFinalized: () => undefined,
      requestBudgetDecision: async () => undefined,
    });

    expect(order).toEqual([]);
    expect(outcomeRecorded).toBe(false);
  });

  test("live-turn bundle failure is never ACK-safe and runs no post-commit effects", async () => {
    const providerError = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    const effects: string[] = [];
    const context = workerContext(
      {
        settleTerminalBundle: async () => {
          throw new Error("bundle unavailable");
        },
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          effects.push("task-sync");
        },
      },
    );

    const result = await settleTurnTerminally(context, {
      kind: "live_turn",
      activationUserId: null,
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      status: "error",
      pushOutcome: null,
      operationalFailure: true,
      sawPersistedFailureEvent: false,
      failureMessage: providerError.message,
      interrupted: false,
      failed: true,
      needsWork: false,
      providerAuthError: providerError,
      providerAuthSelection: { auth_source: "user_subscription", provider: "codex" } as ProviderAuthSelectionRow,
      budgetStopped: false,
      markTurnOutcomeRecorded: (recorded) => effects.push(`recorded:${recorded}`),
      markBudgetPauseFinalized: () => effects.push("budget"),
      requestBudgetDecision: async () => {
        effects.push("decision");
      },
      onTurnSettled: async () => {
        effects.push("settled-hook");
      },
    });

    expect(result).toMatchObject({ ackSafe: false, ownsTerminalSettlement: false });
    expect(effects).toEqual(["recorded:false"]);
  });

  test("every worker disposition reports a failed bundle as ACK-unsafe instead of throwing", async () => {
    const effects: string[] = [];
    const context = workerContext(
      {
        settleTerminalBundle: async () => {
          throw new Error("bundle unavailable");
        },
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          effects.push("task-sync");
        },
      },
    );
    const identity = { sessionId: "session-a", taskId: "task-a", turnId: "turn-a" };
    const providerError = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    const dispositions = [
      {
        kind: "budget_pause" as const,
        ...identity,
        markBudgetPauseFinalized: () => effects.push("budget"),
        requestBudgetDecision: async () => {
          effects.push("decision");
        },
      },
      { kind: "pre_provider_abort" as const, ...identity, error: { message: "aborted" } },
      { kind: "pre_provider_abort" as const, ...identity },
      { kind: "unsafe_replay" as const, ...identity, message: "refused" },
      { kind: "contention_cancel" as const, ...identity },
      { kind: "contention_queue_failure" as const, ...identity, message: "busy", providerError },
    ];

    for (const disposition of dispositions) {
      expect(await settleTurnTerminally(context, disposition)).toMatchObject({
        ackSafe: false,
        ownsTerminalSettlement: false,
      });
    }
    expect(effects).toEqual([]);
  });

  test("contention cancel and failure require their exact durable bundles", async () => {
    const cancelOrder: string[] = [];
    let cancelBundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const cancelContext = workerContext(
      {
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          cancelBundle = input;
          cancelOrder.push("transaction");
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "interrupted",
            messages: [],
            pushTransition: { flipped: false },
            turnOutcomeRecorded: false,
          };
        },
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          cancelOrder.push("task-sync");
        },
      },
    );
    await settleTurnTerminally(cancelContext, {
      kind: "contention_cancel",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
    });
    expect(cancelOrder).toEqual(["transaction", "task-sync"]);
    expect(cancelBundle).toMatchObject({
      turnId: "turn-a",
      status: "interrupted",
      messages: [{ idempotencyKey: "terminal-lifecycle:interrupted" }],
    });

    const failureOrder: string[] = [];
    let failureBundle: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0] | undefined;
    const providerError = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    const failureContext = workerContext(
      {
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          failureBundle = input;
          failureOrder.push("transaction");
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "error",
            messages: [],
            pushTransition: { flipped: false },
            turnOutcomeRecorded: false,
          };
        },
      } as unknown as AgentSessionStore,
      {
        syncTaskStatus: async () => {
          failureOrder.push("task-sync");
        },
      },
    );
    await settleTurnTerminally(failureContext, {
      kind: "contention_queue_failure",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      message: "queue failed",
      providerError,
    });
    expect(failureOrder).toEqual(["transaction", "task-sync"]);
    expect(failureBundle).toMatchObject({
      turnId: "turn-a",
      status: "error",
      messages: [
        { idempotencyKey: "terminal-error", content: { message: "queue failed" } },
        {
          idempotencyKey: "terminal-lifecycle:error",
          content: { status: "error", error_code: providerError.code },
        },
      ],
    });
  });

  test("production callers cannot import terminal primitives to compose sequences", () => {
    for (const path of [
      "../agent-worker.ts",
      "../settlement-recovery.ts",
      "../legacy-follow-up-drain.ts",
      "../../agent/orphan-session-recovery.ts",
    ]) {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      expect(source).toContain("settleTurnTerminally");
      expect(source).not.toMatch(
        /(?:finalizeSessionStatus|settleLivePushTerminalStatus|settleFinalDeliveryAttempt|finalizeSettlementRecoverySession|finalizeOrphanSession|finalizeLegacyDomainFollowUpSession)/,
      );
    }
  });

  test("scheduled dead-letter accounts after its CAS and suppresses push delivery", async () => {
    const order: string[] = [];
    let executionStatus = "enqueued";
    let finished = false;
    let sends = 0;
    const store = {
      settleTerminalBundle: async () => {
        order.push("commit");
        return {
          durable: true as const,
          ownsTerminalSettlement: true,
          effectiveTerminalStatus: "error",
          messages: [],
          pushTransition: transition(),
          turnOutcomeRecorded: false,
        };
      },
    } as unknown as AgentSessionStore;
    const crashHandler = createCrashTerminalTransitionHandler({
      pool: {
        query: async () => {
          executionStatus = "failed";
          finished = true;
          order.push("account");
          return { rows: [], rowCount: 1 };
        },
      } as unknown as PgPool,
      notifyTaskSettled: () => {
        order.push("policy-suppressed");
        if (!finished) sends += 1;
      },
    });
    const context = workerContext(store, {
      onPushTerminalTransition: async (result) => {
        expect(result.transitionKey).toBe("stable-transition");
        await crashHandler(result);
      },
    });
    await settleTurnTerminally(context, {
      kind: "final_delivery",
      job: finalJob(),
      settlement: { kind: "durable_retry_rejected", reason: "usage_persisted" },
    });
    expect(order).toEqual(["commit", "account", "policy-suppressed"]);
    expect({ executionStatus, finished, sends }).toEqual({ executionStatus: "failed", finished: true, sends: 0 });
  });

  test("a persistent replacement failure retains its diagnostic and hides user retry", async () => {
    const replacement = new SandboxPersistentReplacementError(
      "Persistent sandbox replacement cannot retire concrete session sbx_stale because Vercel deletion is not session-fenced",
      { disposition: "unsafe" },
    );
    const appended: Array<{ message: string; cause: string | undefined; recoverable: boolean | undefined }> = [];
    // `final_delivery` now writes its messages through the atomic bundle, so the
    // diagnostic is read off the bundle input rather than off a separate
    // `appendSyntheticWorkerError` call. The assertion below is unchanged: the
    // point of this test is the message, cause and recoverability the user ends
    // up with, not which store method carried them.
    const context = workerContext(
      {
        finalizePushTerminalTransition: async () => transition(),
        finalizeWithTask: async () => ({ flipped: true }),
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          for (const message of input.messages) {
            if (message.message_type !== "error") continue;
            const content = message.content as { message?: string; cause_code?: string; recoverable?: boolean };
            appended.push({
              message: content.message ?? "",
              cause: content.cause_code,
              recoverable: content.recoverable,
            });
          }
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "error",
            messages: [],
            pushTransition: { flipped: false } as const,
            turnOutcomeRecorded: false,
          };
        },
      } as unknown as AgentSessionStore,
      {},
    );

    await settleTurnTerminally(context, {
      kind: "final_delivery",
      job: finalJob(),
      settlement: { kind: "delivery_crash", error: new SandboxUnavailableError(replacement) },
    });

    expect(appended).toEqual([
      {
        message: `${SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX} ${replacement.message}`,
        cause: "workspace_restore_failed",
        recoverable: false,
      },
    ]);
  });

  test("a transient persistent replacement failure keeps the ordinary retry action", async () => {
    const replacement = new SandboxPersistentReplacementError("snapshot rebind response was indeterminate", {
      disposition: "retryable",
    });
    const appended: Array<{ message: string; cause: string | undefined; recoverable: boolean | undefined }> = [];
    // `final_delivery` now writes its messages through the atomic bundle, so the
    // diagnostic is read off the bundle input rather than off a separate
    // `appendSyntheticWorkerError` call. The assertion below is unchanged: the
    // point of this test is the message, cause and recoverability the user ends
    // up with, not which store method carried them.
    const context = workerContext(
      {
        finalizePushTerminalTransition: async () => transition(),
        finalizeWithTask: async () => ({ flipped: true }),
        settleTerminalBundle: async (input: Parameters<NonNullable<AgentSessionStore["settleTerminalBundle"]>>[0]) => {
          for (const message of input.messages) {
            if (message.message_type !== "error") continue;
            const content = message.content as { message?: string; cause_code?: string; recoverable?: boolean };
            appended.push({
              message: content.message ?? "",
              cause: content.cause_code,
              recoverable: content.recoverable,
            });
          }
          return {
            durable: true,
            ownsTerminalSettlement: true,
            effectiveTerminalStatus: "error",
            messages: [],
            pushTransition: { flipped: false } as const,
            turnOutcomeRecorded: false,
          };
        },
      } as unknown as AgentSessionStore,
      {},
    );

    await settleTurnTerminally(context, {
      kind: "final_delivery",
      job: finalJob(),
      settlement: { kind: "delivery_crash", error: new SandboxUnavailableError(replacement) },
    });

    expect(appended).toEqual([
      {
        message: FINAL_ATTEMPT_ERROR_MESSAGE,
        cause: "workspace_restore_failed",
        recoverable: true,
      },
    ]);
  });

  test("a failed dead-letter loser cannot fabricate output over a needs_input winner", async () => {
    let notifications = 1;
    let lifecycles = 1;
    const store = {
      settleTerminalBundle: async () => ({
        durable: true as const,
        ownsTerminalSettlement: false,
        messages: [],
        pushTransition: { flipped: false as const },
        turnOutcomeRecorded: false,
      }),
    } as unknown as AgentSessionStore;
    const context = workerContext(store, {
      onPushTerminalTransition: async () => {
        notifications += 1;
        lifecycles += 1;
      },
    });
    await settleTurnTerminally(context, {
      kind: "final_delivery",
      job: finalJob(),
      settlement: { kind: "delivery_crash", error: new Error("boom") },
    });
    expect(notifications).toBe(1);
    expect(lifecycles).toBe(1);
  });

  test("notification failure is guarded and cannot replay or fail settlement", async () => {
    let warnings = 0;
    const store = {
      finalizePushTerminalTransition: async () => transition(),
      finalizeWithTask: async () => ({ flipped: true }),
    } as unknown as AgentSessionStore;
    const context = workerContext(store, {
      onPushTerminalTransition: async () => {
        throw new Error("notification unavailable");
      },
      log: { warn: () => warnings++, error: () => undefined },
    });
    await expect(
      settleTurnTerminally(context, {
        kind: "final_delivery",
        job: finalJob(),
        settlement: { kind: "delivery_crash", error: new Error("boom") },
      }),
    ).resolves.toMatchObject({ flipped: true });
    expect(warnings).toBe(1);
  });

  function redeliveryStore(receipt: () => Promise<TerminalBundleSettlementReceipt>) {
    const bundles: Array<{ status: string; turnId: string; messages: unknown[] }> = [];
    const store = {
      finalizeWithTask: async () => {
        throw new Error("a redelivery must not save its status apart from its lifecycle row");
      },
      settleTerminalBundle: async (input: TerminalBundleSettlementInput) => {
        bundles.push({
          status: input.status,
          turnId: input.turnId,
          messages: input.messages.map((message) => ({ key: message.idempotencyKey, content: message.content })),
        });
        return receipt();
      },
    } as unknown as AgentSessionStore;
    return { store, bundles };
  }

  test.each([
    ["settled", "idle"],
    ["settlement_failed", "error"],
    ["archived", null],
    ["settlement_pending", null],
  ] as const)("settles durable turn settlement %s as session status %s in one bundle", async (state, status) => {
    const { store, bundles } = redeliveryStore(async () => ({
      durable: true,
      ownsTerminalSettlement: true,
      effectiveTerminalStatus: "idle",
      messages: [],
      pushTransition: { flipped: false },
      turnOutcomeRecorded: false,
    }));
    const result = await settleTurnTerminally(workerContext(store), {
      kind: "settlement_redelivery",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      state,
    });
    expect(result.ackSafe).toBe(true);
    expect(bundles).toEqual(
      status
        ? [
            {
              status,
              turnId: "turn-a",
              messages: [{ key: "settlement-redelivery-lifecycle", content: { type: "lifecycle", status } }],
            },
          ]
        : [],
    );
  });

  test("a redelivery that finds the turn already ended is acknowledged without owning a settlement", async () => {
    const { store } = redeliveryStore(async () => ({
      durable: true,
      ownsTerminalSettlement: false,
      effectiveTerminalStatus: null,
      messages: [],
      pushTransition: { flipped: false },
      turnOutcomeRecorded: false,
    }));
    const result = await settleTurnTerminally(workerContext(store), {
      kind: "settlement_redelivery",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      state: "settled",
    });
    expect(result).toMatchObject({ flipped: false, ownsTerminalSettlement: false, ackSafe: true });
  });

  test("a redelivery whose bundle was not saved is never acknowledged", async () => {
    const { store } = redeliveryStore(async () => {
      throw new Error("lifecycle write failed");
    });
    const result = await settleTurnTerminally(workerContext(store), {
      kind: "settlement_redelivery",
      sessionId: "session-a",
      taskId: "task-a",
      turnId: "turn-a",
      state: "settlement_failed",
    });
    expect(result).toMatchObject({ flipped: false, ownsTerminalSettlement: false, ackSafe: false });
  });

  /** The recovery's one transaction (status flip + terminal row), then `finishTurnSettlement` on the pool. */
  function recoveryPool(
    sessionStatus: AgentSessionStatus,
    finishResults: Array<{ rows: unknown[]; rowCount: number }>,
  ) {
    const transaction: Array<{ sql: string; params: unknown[] }> = [];
    const finish: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          transaction.push({ sql, params });
          if (sql.includes("FROM tasks WHERE id = $1 FOR UPDATE")) return { rows: [{ id: params[0] }] };
          if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
            return { rows: [{ task_id: "task-a", status: sessionStatus, provider_options: null }] };
          }
          if (sql.includes("next_seq")) return { rows: [{ id: "user-message-a", next_seq: 9 }] };
          if (sql.includes("INSERT INTO agent_messages")) {
            return { rows: [{ id: params[0], seq: 9, parent_id: "user-message-a", created_at: params[5] }] };
          }
          return { rows: [], rowCount: 1 };
        },
        release: () => undefined,
      }),
      query: async (sql: string, params: unknown[] = []) => {
        finish.push({ sql, params });
        return finishResults[finish.length - 1] ?? { rows: [], rowCount: 0 };
      },
    } as unknown as PgPool;
    return { pool, transaction, finish };
  }

  test.each([
    ["settled", "idle", "completed"],
    ["settlement_failed", "error", "failed"],
  ] as const)("recovery state %s ends the turn with one terminal %s row, like the live path", async (state, status, taskStatus) => {
    const { pool, transaction, finish } = recoveryPool("running", [{ rows: [], rowCount: 1 }]);
    const published: AgentEventEnvelope[] = [];

    await settleTurnTerminally(
      { owner: "recovery", pool, publishEnvelope: (envelope) => void published.push(envelope) },
      { kind: "recovery", sessionId: "session-a", taskId: "task-a", turnId: "turn-a", state },
    );

    const insert = transaction.find(({ sql }) => sql.includes("INSERT INTO agent_messages"));
    expect(JSON.parse(String(insert?.params[3]))).toEqual({ type: "lifecycle", status });
    expect(transaction.find(({ sql }) => sql.includes("UPDATE agent_sessions"))?.params[1]).toBe(status);
    expect(transaction.find(({ sql }) => sql.includes("UPDATE tasks"))?.params[1]).toBe(taskStatus);
    expect(transaction.at(-1)?.sql).toBe("COMMIT");
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      session_id: "session-a",
      seq: 9,
      message_type: "lifecycle",
      content: { type: "lifecycle", status },
    });
    expect(finish).toHaveLength(1);
  });

  test("a recovery redelivered after the turn already ended writes and publishes no second row", async () => {
    const { pool, transaction } = recoveryPool("idle", [
      { rows: [], rowCount: 0 },
      { rows: [{ state: "settled", reply_message_id: "reply-a", resume_attempts: 1 }], rowCount: 1 },
    ]);
    const published: AgentEventEnvelope[] = [];

    await settleTurnTerminally(
      { owner: "recovery", pool, publishEnvelope: (envelope) => void published.push(envelope) },
      { kind: "recovery", sessionId: "session-a", taskId: "task-a", turnId: "turn-a", state: "settled" },
    );

    expect(transaction.some(({ sql }) => sql.includes("INSERT INTO agent_messages"))).toBe(false);
    expect(published).toEqual([]);
  });

  test.each([
    "missing",
    "still_pending",
  ] as const)("refuses ACK-safe recovery when settlement proof is %s", async (outcome) => {
    const { pool } = recoveryPool("running", [
      { rows: [], rowCount: 0 },
      outcome === "missing"
        ? { rows: [], rowCount: 0 }
        : { rows: [{ state: "settlement_pending", reply_message_id: "reply-a", resume_attempts: 1 }], rowCount: 1 },
    ]);

    await expect(
      settleTurnTerminally(
        { owner: "recovery", pool },
        {
          kind: "recovery",
          sessionId: "session-a",
          taskId: "task-a",
          turnId: "turn-a",
          state: "settled",
        },
      ),
    ).rejects.toMatchObject({
      name: TurnSettlementAckUnsafeError.name,
      code: "TURN_SETTLEMENT_ACK_UNSAFE",
      result: { outcome },
    });
  });

  test("accepts an idempotent recovery when terminal settlement truth already exists", async () => {
    const { pool } = recoveryPool("idle", [
      { rows: [], rowCount: 0 },
      { rows: [{ state: "settled", reply_message_id: "reply-a", resume_attempts: 1 }], rowCount: 1 },
    ]);

    await expect(
      settleTurnTerminally(
        { owner: "recovery", pool },
        {
          kind: "recovery",
          sessionId: "session-a",
          taskId: "task-a",
          turnId: "turn-a",
          state: "settled",
        },
      ),
    ).resolves.toMatchObject({ flipped: true });
  });

  test("retries an orphan tail collision before committing its failed CAS and messages", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    let nextSeq = 2;
    let collisionInjected = false;
    const query = async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT sessions.task_id")) {
        return { rows: [{ task_id: "task-a", turn_id: "turn-a" }], rowCount: 1 };
      }
      if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
        return {
          rows: [
            {
              id: "session-a",
              status: "running",
              provider_options: { studio_turn_claim_message_id: "turn-a" },
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM agent_messages") && sql.includes("WHERE id = $1")) return { rows: [], rowCount: 0 };
      if (sql.includes("INSERT INTO agent_messages")) {
        if (!collisionInjected) {
          collisionInjected = true;
          return { rows: [], rowCount: 0 };
        }
        nextSeq += 1;
        const content = JSON.parse(String(params[4]));
        return {
          rows: [
            {
              id: params[0],
              session_id: params[1],
              seq: String(nextSeq),
              role: params[2],
              message_type: params[3],
              content,
              parent_id: null,
              subagent_id: null,
              created_at: params[7],
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("push_terminal_transition_seq")) {
        return {
          rows: [
            {
              task_id: "task-a",
              transition_seq: "3",
              settlement_activity_at: "2026-08-17T12:00:00.000Z",
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    };
    const client = { query, release: () => undefined };
    const pool = {
      connect: async () => client,
    } as unknown as PgPool;
    const lastMessageAt = new Date("2026-08-17T12:00:00.000Z");

    const result = await settleTurnTerminally(
      {
        owner: "orphan",
        pool,
        log: { error: () => undefined },
        now: () => lastMessageAt,
      },
      {
        kind: "orphan",
        sessionId: "session-a",
        neverStarted: false,
      },
    );

    expect(result).toMatchObject({
      flipped: true,
      effectiveTerminalStatus: "error",
      pushTransition: { flipped: true, outcome: "failed" },
    });
    expect(calls.some((call) => call.sql.includes("push_terminal_transition_seq"))).toBe(true);
    expect(calls.filter((call) => call.sql.includes("INSERT INTO agent_messages"))).toHaveLength(3);
    expect(calls.at(-1)?.sql).toBe("COMMIT");
  });

  test("keeps legacy drain terminal writes transaction-scoped and ordered", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };

    await settleTurnTerminally(
      { owner: "legacy_drain", client: client as unknown as TurnSettlementTransaction },
      {
        kind: "legacy_drain",
        sessionId: "session-a",
        taskId: "task-a",
        turnId: "turn-a",
        markerField: "drained_by",
        markerValue: "legacy_domain_follow_up_drain_v1",
      },
    );

    expect(calls.slice(0, 3).map((call) => call.sql)).toEqual([
      `UPDATE agent_messages
            SET content = content || jsonb_build_object($3::text, $4::text)
          WHERE id = $1
            AND session_id = $2`,
      "UPDATE agent_sessions SET status = 'idle', updated_at = now() WHERE id = $1",
      `UPDATE tasks SET status = CASE WHEN assigned_to IS NOT NULL AND $2::text <> 'running' THEN 'review' ELSE $2::text END, updated_at = now()
          WHERE id = $1 AND status <> $2 AND ($2::text = 'running' OR status = 'running')`,
    ]);
    expect(calls.slice(0, 3).map((call) => call.params)).toEqual([
      ["turn-a", "session-a", "drained_by", "legacy_domain_follow_up_drain_v1"],
      ["session-a"],
      ["task-a", "completed"],
    ]);
    expect(calls).toHaveLength(5);
    // Lock before reading manual stage ownership, using the caller's transaction.
    expect(calls[3]?.sql).toContain("SELECT w.id FROM work_items");
    expect(calls[3]?.sql).toContain("FOR UPDATE OF w");
    expect(calls[3]?.params).toEqual(["task-a"]);
    expect(calls[4]?.sql).toContain("UPDATE work_items");
    expect(calls[4]?.sql).toContain("INSERT INTO work_item_events");
    expect(calls[4]?.params).toEqual(["task-a", null, true, false, false, false]);
  });
});
