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
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PgPool } from "../../__tests__/setup.ts";
import type { QueryFn } from "../../agent/loop.ts";
import type { ProviderAuthSelectionRow } from "../../integrations/provider-subscription-store.ts";
import { isTerminalLifecycleEnvelope } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  assistantText,
  fakeCostAggregator,
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  recordingQuery,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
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
installAgentWorkerEnvBaseline();

describe("createAgentWorker", () => {
  test("passes v2 runtime capability tools and MCP servers into the SDK turn", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    let seenPrompt = "";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "generate with imagegen",
      resolveRuntimeConfig: async () => ({
        provider: "claude" as const,
        allowedTools: ["Read", "mcp__imagegen__generate_image"],
        mcpServers: {
          imagegen: {
            type: "stdio",
            command: "bun",
            args: ["run", "/srv/worker-engine/src/tools/mcp-imagegen.ts"],
            alwaysLoad: true,
          },
        },
        runtimeCapabilityPrompt:
          "Runtime capabilities (worker preflight):\n- node: missing — Do not call node or npm; use Bun-native commands instead.",
      }),
      queryFn: (params) => {
        seenOptions = params.options;
        seenPrompt = String(params.prompt);
        return mockQuery([initMsg(), resultSuccess()])(params);
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.allowedTools).toContain("mcp__imagegen__generate_image");
    expect(seenOptions?.mcpServers?.imagegen).toMatchObject({
      command: "bun",
      args: ["run", "/srv/worker-engine/src/tools/mcp-imagegen.ts"],
      alwaysLoad: true,
    });
    expect(seenPrompt).toContain("Runtime capabilities (worker preflight):");
    expect(seenPrompt).toContain("Do not call node or npm");
  });

  test("passes queued model and reasoning selections into the SDK turn", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "use selected runtime settings",
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        model: "claude-opus-4-7",
        imageModel: "openai/gpt-5-image",
        videoModel: "bytedance/seedance-2.0-fast",
        reasoningEffort: "xhigh",
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.model).toBe("claude-opus-4-7");
    expect(seenOptions?.effort).toBe("xhigh");
    expect(seenOptions?.mcpServers?.imagegen).toMatchObject({
      env: expect.objectContaining({
        IMAGE_GEN_MODEL: "openai/gpt-5-image",
        VIDEO_GEN_MODEL: "bytedance/seedance-2.0-fast",
      }),
    });
  });

  // Sending any number here caps the turn's inner loop. Without a configured
  // ceiling the SDK must receive none at all, so the agent iterates until the
  // work is done and the budget/deadline guards decide when it stops.
  test("never sends a worker turn cap to the SDK", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "run as long as it takes",
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.maxTurns).toBeUndefined();
  });

  test("does not interrupt a Fable turn because presentation wording matched a server regex", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let queryCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Build a complete investor pitch deck",
      queryFn: (...args) => {
        queryCalls++;
        return mockQuery([initMsg(), resultSuccess()])(...args);
      },
      sessionBudgetGuard: {
        async getState() {
          return { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
        },
        async bump() {
          throw new Error("not used");
        },
        async recordEstimatedSpend() {
          throw new Error("not used");
        },
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        model: "claude-fable-5",
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(queryCalls).toBe(1);
    expect(s.statusHistory).toEqual(["running", "idle"]);
    expect(JSON.stringify(s.messages)).not.toContain("awaiting_user");
  });

  test("pauses an already-exhausted durable session before prompt resolution or provider execution", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let promptCalls = 0;
    let queryCalls = 0;
    const budgetDecisions: Array<{
      sessionId: string;
      taskId: string;
      snapshot: { completed: string[]; pending: string[]; files: string[] };
    }> = [];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        promptCalls++;
        return "must not resolve";
      },
      queryFn: (...args) => {
        queryCalls++;
        return mockQuery([initMsg(), resultSuccess()])(...args);
      },
      sessionBudgetGuard: {
        async getState() {
          return { spentUsd: 10, budgetUsd: 10, remainingUsd: 0, paused: true };
        },
        async bump() {
          throw new Error("not used");
        },
        async recordEstimatedSpend() {
          throw new Error("not used");
        },
      },
      requestBudgetDecision: async (input) => {
        budgetDecisions.push(input);
        await s.store.setStatus(input.sessionId, "awaiting_user");
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "continue with the queued follow-up",
        queuedUserAuthor: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: null,
        },
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(promptCalls).toBe(0);
    expect(queryCalls).toBe(0);
    expect(s.messages[0]).toMatchObject({
      id: MESSAGE_ID,
      role: "user",
      content: {
        type: "message",
        role: "user",
        text: "continue with the queued follow-up",
      },
    });
    expect(b.published[0]?.id).toBe(MESSAGE_ID);
    expect(s.statusHistory).toEqual(["running", "interrupted", "awaiting_user"]);
    expect(s.finalizeCalls.at(-1)?.opts?.providerObservation).toBeUndefined();
    expect(s.session.turn_count).toBe(0);
    expect(budgetDecisions).toEqual([
      {
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        snapshot: { completed: [], pending: [], files: [] },
      },
    ]);
    expect(b.sidePublished).toEqual([]);
  });

  test("passes remaining budget to host Claude and uses the worker interrupt backstop without user cost warnings", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    let interrupted = false;
    let release: (() => void) | null = null;
    const budgetDecisions: Array<{ sessionId: string; taskId: string }> = [];
    const queryFn: QueryFn = (params) => {
      seenOptions = params.options;
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      async function* messages(): AsyncIterable<SDKMessage> {
        yield initMsg("sdk-budget-stop");
        yield {
          ...assistantText("partial answer"),
          message: {
            id: "budget-message",
            role: "assistant",
            model: "claude-opus-4-8",
            content: [{ type: "text", text: "partial answer" }],
            usage: { input_tokens: 1_000_000, output_tokens: 1_000 },
          },
        } as SDKMessage;
        await stopped;
      }
      const stream = messages() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
      stream.interrupt = async () => {
        interrupted = true;
        release?.();
      };
      return stream;
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "work until the server stops you",
      queryFn,
      sessionBudgetGuard: {
        async getState() {
          return { spentUsd: 0, budgetUsd: 0.01, remainingUsd: 0.01, paused: false };
        },
        async claimEstimatedSpendOccurrence() {
          return true;
        },
        async bump() {
          throw new Error("not used");
        },
        async recordEstimatedSpend() {
          throw new Error("not used");
        },
      },
      requestBudgetDecision: async (input) => {
        budgetDecisions.push({ sessionId: input.sessionId, taskId: input.taskId });
        await s.store.setStatus(input.sessionId, "awaiting_user");
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.maxBudgetUsd).toBe(0.01);
    expect(interrupted).toBe(true);
    expect(s.statusHistory).toEqual(["running", "interrupted", "awaiting_user"]);
    expect(s.finalizeCalls.at(-1)?.opts?.providerObservation).toEqual({ failureKind: null });
    expect(s.session.turn_count).toBe(0);
    expect(b.published.filter(isTerminalLifecycleEnvelope)).toHaveLength(1);
    expect(b.published.find(isTerminalLifecycleEnvelope)?.content).toMatchObject({
      type: "lifecycle",
      status: "interrupted",
    });
    expect(budgetDecisions).toEqual([{ sessionId: SESSION_ID, taskId: TASK_ID }]);
    expect(b.sidePublished).toEqual([]);
    expect(b.sidePublished.some(({ event }) => event.type === "session_cost_warning")).toBe(false);
    expect(s.messages.some((message) => message.message_type === "error")).toBe(false);
  });

  test("omits the SDK budget for a personal subscription while Studio funding receives the remaining cap", async () => {
    const studioRun = async (
      fundingSource: ProviderAuthSelectionRow["funding_source"],
    ): Promise<number | undefined> => {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      let maxBudgetUsd: number | undefined;
      const selection: ProviderAuthSelectionRow = {
        id: "10000000-0000-4000-8000-000000000021",
        agent_session_id: SESSION_ID,
        message_id: MESSAGE_ID,
        provider: "claude",
        auth_source: fundingSource === "personal_subscription" ? "user_subscription" : "studio",
        actor_user_id_snapshot: USER_ID,
        account_id_snapshot: fundingSource === "personal_subscription" ? "20000000-0000-4000-8000-000000000022" : null,
        account_label_snapshot: fundingSource === "personal_subscription" ? "Personal Claude" : null,
        auth_epoch_snapshot: fundingSource === "personal_subscription" ? "30000000-0000-4000-8000-000000000023" : null,
        funding_source: fundingSource,
        selection_reason: null,
        created_at: new Date().toISOString(),
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "finish this deterministic test turn",
        queryFn: (input) => {
          maxBudgetUsd = input.options?.maxBudgetUsd;
          return mockQuery([initMsg(), resultSuccess()])(input);
        },
        providerAuthRuntime: {
          resolveSelection: async () => ({
            enabled: true,
            selection,
            actorUserId: USER_ID,
            resetProviderContinuity: false,
          }),
          materialize: async () =>
            fundingSource === "studio"
              ? { source: "studio", providerAuth: { source: "studio" } }
              : {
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
                },
          finalize: async () => ({}),
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        sessionBudgetGuard: {
          async getState() {
            return { spentUsd: 2, budgetUsd: 5, remainingUsd: 3, paused: false };
          },
          async bump() {
            throw new Error("not used");
          },
          async recordEstimatedSpend() {
            throw new Error("not used");
          },
        },
        pollMs: 5,
      });
      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();
      return maxBudgetUsd;
    };

    expect(await studioRun("studio")).toBe(3);
    expect(await studioRun("personal_subscription")).toBeUndefined();
  });

  // `checkQuota` admits a turn and is never consulted again, so a turn admitted
  // with $2 of balance left could run up $30 — nothing bounded it once it was
  // under way. The payer's remaining allowance now rides into the turn.
  test("a Studio-funded turn is bounded by what is left of the payer's balance", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const costs = fakeCostAggregator();
    const collaboratorId = "10000000-0000-4000-8000-000000000001";
    let quotaActor: string | undefined;
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "spend carefully",
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      checkQuota: async (actor) => {
        quotaActor = actor;
        return { allowed: true, remainingUsd: 4.25 };
      },
      costAggregator: costs.costAggregator,
      pool: {
        async query(sql: string) {
          if (sql.includes("SELECT am.id, am.session_id, s.task_id, am.role, am.message_type, am.content")) {
            return {
              rows: [
                {
                  id: MESSAGE_ID,
                  session_id: SESSION_ID,
                  task_id: TASK_ID,
                  role: "user",
                  message_type: "message",
                  content: { type: "message", role: "user", author: { id: collaboratorId } },
                },
              ],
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
      } as never,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.maxBudgetUsd).toBe(4.25);
    expect(quotaActor).toBe(collaboratorId);
    expect(costs.tokenAttemptUsage[0]?.[4]).toMatchObject({ actorUserId: collaboratorId, fundingSource: "studio" });
  });

  // A collaborator who is not the chat creator spends their own per-user cap in
  // the chat's team; a job from a pre-actor API still bills the creator.
  test("re-checks quota and attributes usage to the turn actor in the task's team", async () => {
    const SENDER_ID = "00000000-0000-4000-8000-000000000a01";
    const runAs = async (actorUserId: string | undefined) => {
      const q = fakeQueue();
      const c = fakeCostAggregator();
      const quotaCalls: unknown[][] = [];
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: fakeStore().store,
        bus: fakeBus().bus,
        resolvePrompt: async () => "collaborate",
        queryFn: mockQuery([initMsg(), resultSuccess()]),
        costAggregator: c.costAggregator,
        checkQuota: async (...args) => {
          quotaCalls.push(args);
          return { allowed: true, remainingUsd: null };
        },
        pool: {
          async query(sql: string) {
            if (sql.includes("FROM tasks") && sql.includes("WHERE id = $1")) {
              return { rows: [{ sandbox_name: null, team_id: TEAM_ID, created_by: USER_ID, project_id: null }] };
            }
            return { rows: [] };
          },
        } as never,
        pollMs: 5,
      });
      q.manager.enqueue(
        payloadJob({
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          ...(actorUserId ? { actorUserId } : {}),
        }),
      );
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();
      return { quotaCalls, usageCtx: c.tokenAttemptUsage[0]?.[4] };
    };

    expect(await runAs(SENDER_ID)).toEqual({
      quotaCalls: [[SENDER_ID, TEAM_ID]],
      usageCtx: {
        sessionId: SESSION_ID,
        turnMessageId: MESSAGE_ID,
        actorUserId: SENDER_ID,
        authSource: "studio",
        fundingSource: "studio",
      },
    });
    expect(await runAs(undefined)).toEqual({
      quotaCalls: [[USER_ID, TEAM_ID]],
      usageCtx: {
        sessionId: SESSION_ID,
        turnMessageId: MESSAGE_ID,
        actorUserId: USER_ID,
        authSource: "studio",
        fundingSource: "studio",
      },
    });
  });

  // Two independent bounds; whichever binds first has to win, or the looser one
  // becomes a way around the tighter.
  test("the tighter of balance and session ceiling bounds the turn", async () => {
    const runWith = async (remainingUsd: number, sessionRemainingUsd: number) => {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "spend carefully",
        queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
          seenOptions = options;
        }),
        checkQuota: async () => ({ allowed: true, remainingUsd }),
        pool: {
          async query(sql: string) {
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
        } as never,
        sessionBudgetGuard: {
          async getState() {
            return { spentUsd: 0, budgetUsd: sessionRemainingUsd, remainingUsd: sessionRemainingUsd, paused: false };
          },
          async bump() {
            throw new Error("not used");
          },
          async recordEstimatedSpend() {
            throw new Error("not used");
          },
        },
        pollMs: 5,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();
      return seenOptions?.maxBudgetUsd;
    };

    expect(await runWith(4, 50)).toBe(4);
    expect(await runWith(500, 12)).toBe(12);
  });

  // An unlimited-budget team with no per-user cap reports no bound at all, and
  // that must not silently become a $0 ceiling.
  test("a null allowance leaves the turn unbounded rather than capped at zero", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let seenOptions: Parameters<QueryFn>[0]["options"] | undefined;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "spend freely",
      queryFn: recordingQuery([initMsg(), resultSuccess()], (options) => {
        seenOptions = options;
      }),
      checkQuota: async () => ({ allowed: true, remainingUsd: null }),
      // Production default: no session ceiling either, so nothing bounds this.
      sessionBudgetGuard: {
        async getState() {
          return { spentUsd: 0, budgetUsd: null, remainingUsd: null, paused: false };
        },
        async bump() {
          throw new Error("not used");
        },
        async recordEstimatedSpend() {
          throw new Error("not used");
        },
      },
      pool: {
        async query(sql: string) {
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
      } as never,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenOptions?.maxBudgetUsd).toBeUndefined();
  });

  test("forces a scheduled turn onto Studio funding, and never runs a legacy server-authored repair at all", async () => {
    const seenEligibility: boolean[] = [];
    for (const payload of [
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        scheduledRunExecutionId: "schedule-1",
      }),
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: "00000000-0000-4000-8000-0000000000ce",
        serverPrompt: "server-owned repair",
      }),
    ]) {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "ordinary prompt",
        queryFn: mockQuery([initMsg(), resultSuccess()]),
        providerAuthRuntime: {
          resolveSelection: async (input: { personalAuthEligible: boolean }) => {
            seenEligibility.push(input.personalAuthEligible);
            return { enabled: true, selection: null, actorUserId: USER_ID, resetProviderContinuity: false };
          },
        } as never,
        // The drain reaches a real transaction; this session has no durable
        // repair row, so it acknowledges and changes nothing.
        pool: {
          connect: async () => ({
            query: async () => ({ rows: [], rowCount: 0 }),
            release: () => undefined,
          }),
          query: async () => ({ rows: [], rowCount: 0 }),
        } as unknown as PgPool,
        pollMs: 5,
      });
      q.manager.enqueue(payload);
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();
    }
    // Only the scheduled turn reaches provider selection: the server-authored
    // repair is drained before any provider, funding, or spend decision exists.
    expect(seenEligibility).toEqual([false]);
  });

  test("keeps a legacy repair job for retry when its drain cannot reach the database", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let providerCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "ordinary prompt",
      queryFn: ((...args: unknown[]) => {
        providerCalls++;
        return mockQuery([initMsg(), resultSuccess()])(...(args as Parameters<QueryFn>));
      }) as unknown as QueryFn,
      // A pool whose every connection fails is the transient-outage case: the
      // row stays active, so acknowledging the job would strand it forever.
      pool: {
        connect: async () => {
          throw new Error("connection terminated unexpectedly");
        },
        query: async () => ({ rows: [], rowCount: 0 }),
      } as unknown as PgPool,
      pollMs: 5,
    });

    const job = payloadJob({
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      messageId: "00000000-0000-4000-8000-0000000000cf",
      serverPrompt: "server-owned repair",
    });
    q.manager.enqueue(job);
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 2_000);
    await worker.stop();

    expect(q.nacked).toEqual([job.id]);
    expect(q.acked).toEqual([]);
    expect(providerCalls).toBe(0);
  });
});
