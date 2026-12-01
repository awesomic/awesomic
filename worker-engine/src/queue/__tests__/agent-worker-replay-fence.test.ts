/**
 * A turn on a person's own server must not run twice after the worker dies.
 *
 * Vercel Sandbox's broker latches a turn's provider admission before its first
 * model request, so a redelivery is refused. DigitalOcean and host turns had no
 * latch: the queue redelivered a turn whose provider had already run, and it
 * ran again — the reply twice, file writes twice, the charge twice (#3211). The
 * worker now records the run at the provider's first event and refuses the
 * redelivery through the same disposition as Vercel. A Vercel turn on a
 * personal subscription or custom proxy never reaches the broker either, so the
 * worker records its run too (#3062). Kept focused so this contract runs
 * independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import type { QueryFn } from "../../agent/loop.ts";
import { PROVIDER_AUTH_SOURCES, type ProviderAuthSource } from "../../integrations/provider-subscription-contract.ts";
import { RUNTIME_BACKEND_KINDS, type RuntimeBackendKind } from "../../runtime/runtime-wire.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  createRuntimeServerReplayFence,
  openWorkerProviderRunFence,
  type RuntimeServerReplayFence,
  usesWorkerLatchedProviderAdmission,
  workerRecordsProviderRun,
} from "../runtime-server-replay-fence.ts";
import { SandboxProviderReplayRefusedError } from "../sandbox-turn-checkout.ts";
import type { TurnFailureStore } from "../turn-failure-store.ts";
import {
  agentWorkerArtifactsRoot,
  createAgentWorker,
  DEFERRED_TEST_DRAIN_TIMEOUT_MS,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

const SDK_SESSION = "sdk-replay-fence";

const providerReply: SDKMessage[] = [
  {
    type: "system",
    subtype: "init",
    agents: [],
    apiKeySource: "user",
    claude_code_version: "2.1.140",
    cwd: agentWorkerArtifactsRoot(),
    tools: [],
    mcp_servers: [],
    model: "claude-opus-4-7",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: "u",
    session_id: SDK_SESSION,
  },
  {
    type: "assistant",
    message: { id: "reply", role: "assistant", content: [{ type: "text", text: "the answer" }] },
    parent_tool_use_id: null,
    uuid: "reply",
    session_id: SDK_SESSION,
  },
  {
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "ok",
    session_id: SDK_SESSION,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    uuid: "u",
  },
] as unknown as SDKMessage[];

const DELIVERY_BOUND_MS = 10_000;
/** Two deliveries, each within its bound. */
const DELIVERY_TEST_TIMEOUT_MS = 2 * DELIVERY_BOUND_MS + 5_000;

/** The admission ledger's semantics, in memory: once recorded, a redelivery is refused until retracted. */
function ledgerFence(options: { recordFails?: boolean } = {}) {
  const admitted = new Set<string>();
  const calls: string[] = [];
  const fence: RuntimeServerReplayFence = {
    async refuseReplay({ turnId }) {
      calls.push("refuse");
      if (admitted.has(turnId)) throw new SandboxProviderReplayRefusedError();
    },
    async recordProviderRun({ turnId }) {
      calls.push("record");
      if (options.recordFails) throw new Error("ledger unavailable");
      admitted.add(turnId);
    },
    async retractProviderRun({ turnId }) {
      calls.push("retract");
      admitted.delete(turnId);
    },
  };
  return { fence, calls };
}

/** Durable retry evidence that admits one retry of a provider that never started. */
function retryingFailureStore(): TurnFailureStore {
  let recorded: { failedAttemptIndex: number; failureClass: string } | null = null;
  return {
    async recordFailure(_sessionId, _messageId, failedAttemptIndex, failureClass) {
      recorded = { failedAttemptIndex, failureClass };
      return true;
    },
    async loadEvidence() {
      return {
        triggerMessageExists: true,
        hasFailureMarker: recorded !== null,
        failedAttemptIndex: recorded?.failedAttemptIndex ?? null,
        failureClass: recorded?.failureClass ?? null,
        hasTranscriptSideEffects: false,
        hasTokenUsage: false,
      };
    },
  };
}

async function deliver(
  fence: RuntimeServerReplayFence,
  query: QueryFn,
  extra: { turnFailureStore?: TurnFailureStore } = {},
) {
  const s = fakeStore();
  const b = fakeBus();
  const q = fakeQueue();
  const order: string[] = [];
  let providerCalls = 0;
  const append = s.store.appendMessage.bind(s.store);
  s.store.appendMessage = async (envelope) => {
    order.push(`append:${envelope.role}:${envelope.message_type}`);
    return append(envelope);
  };
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: b.bus,
    resolvePrompt: async () => "build it",
    runtimeServerReplayFence: {
      refuseReplay: (turn) => {
        order.push("refuse");
        return fence.refuseReplay(turn);
      },
      recordProviderRun: (turn) => {
        order.push("record");
        return fence.recordProviderRun(turn);
      },
      retractProviderRun: (turn) => {
        order.push("retract");
        return fence.retractProviderRun(turn);
      },
    },
    queryFn: (input) => {
      providerCalls += 1;
      order.push("launch");
      return query(input);
    },
    ...extra,
    pollMs: 5,
  });
  q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  try {
    // A bound, not a wait: the file's first delivery pays the worker's cold
    // start, which overran 2 s on a loaded machine.
    await waitFor(() => q.acked.length + q.nacked.length >= 1, DELIVERY_BOUND_MS);
  } finally {
    await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
  }
  const replies = s.messages.filter((m) => m.role === "assistant" && m.message_type === "message");
  return { s, q, order, providerCalls, replies };
}

const replyingProvider: QueryFn = () =>
  (async function* () {
    for (const message of providerReply) yield message;
  })() as never;

describe("worker-latched provider admission", () => {
  test("only the runtimes without a broker latch are fenced by the worker", () => {
    expect(
      Object.fromEntries(RUNTIME_BACKEND_KINDS.map((kind) => [kind, usesWorkerLatchedProviderAdmission(kind)])),
    ).toEqual({
      digitalocean: true,
      [RUNTIME_PROVIDER_CLOUD_RUNNER]: true,
      vercel: false,
      host: true,
    });
  });

  test("every runtime and auth source has exactly one recorder of its provider run", () => {
    // Studio-funded Vercel traffic (all four providers) crosses the broker, which
    // records the run before forwarding the first model request. A personal
    // subscription goes straight to Anthropic or OpenAI and a custom proxy to the
    // person's own endpoint, so the broker never sees them. Only Claude and Codex
    // take those personal sources; Cursor and OpenCode are always Studio-funded.
    const sources: (ProviderAuthSource | null)[] = [null, ...PROVIDER_AUTH_SOURCES];
    expect(
      Object.fromEntries(
        RUNTIME_BACKEND_KINDS.flatMap((runtime) =>
          sources.map((source) => [
            `${runtime}/${source ?? "none"}`,
            workerRecordsProviderRun(runtime, source) ? "worker" : "broker",
          ]),
        ),
      ),
    ).toEqual({
      [`${RUNTIME_PROVIDER_CLOUD_RUNNER}/none`]: "worker",
      [`${RUNTIME_PROVIDER_CLOUD_RUNNER}/user_subscription`]: "worker",
      [`${RUNTIME_PROVIDER_CLOUD_RUNNER}/custom_proxy`]: "worker",
      [`${RUNTIME_PROVIDER_CLOUD_RUNNER}/studio`]: "worker",
      "digitalocean/none": "worker",
      "digitalocean/user_subscription": "worker",
      "digitalocean/custom_proxy": "worker",
      "digitalocean/studio": "worker",
      "vercel/none": "broker",
      "vercel/user_subscription": "worker",
      "vercel/custom_proxy": "worker",
      "vercel/studio": "broker",
      "host/none": "worker",
      "host/user_subscription": "worker",
      "host/custom_proxy": "worker",
      "host/studio": "worker",
    });
  });

  test("a Vercel turn the broker cannot see is recorded by the worker and refused by Vercel's own acquire step", async () => {
    const ledger = ledgerFence();
    const turn = { sessionId: SESSION_ID, turnId: MESSAGE_ID };
    const open = (runtime: RuntimeBackendKind, authSource: ProviderAuthSource | null) =>
      openWorkerProviderRunFence({ runtime, authSource, fence: ledger.fence, pool: undefined, turn });

    expect(await open("vercel", "user_subscription")).toBe(ledger.fence);
    expect(await open("vercel", "custom_proxy")).toBe(ledger.fence);
    // Vercel refuses a redelivery in its acquire step, from the same row.
    expect(ledger.calls).toEqual([]);
    expect(await open("vercel", "studio")).toBeNull();
    expect(await open("vercel", null)).toBeNull();
    expect(await open("digitalocean", "user_subscription")).toBe(ledger.fence);
    expect(ledger.calls).toEqual(["refuse"]);
    await expect(
      openWorkerProviderRunFence({
        runtime: "vercel",
        authSource: "user_subscription",
        fence: undefined,
        pool: undefined,
        turn,
      }),
    ).rejects.toThrow("Durable provider admission pool is unavailable");
  });

  test(
    "records the provider run before saving its reply, so the redelivery never runs the provider again",
    async () => {
      const ledger = ledgerFence();

      const first = await deliver(ledger.fence, replyingProvider);
      expect(first.providerCalls).toBe(1);
      expect(first.replies.map((m) => (m.content as { text?: string }).text)).toEqual(["the answer"]);
      // Refused-or-not is decided before anything runs; the run is recorded once,
      // before the provider is launched.
      expect(first.order[0]).toBe("refuse");
      expect(first.order.filter((step) => step === "record")).toHaveLength(1);
      expect(first.order.indexOf("record")).toBeLessThan(first.order.indexOf("launch"));

      // The worker died before it could settle; the queue delivers the turn again.
      const redelivery = await deliver(ledger.fence, replyingProvider);
      expect(redelivery.providerCalls).toBe(0);
      expect(redelivery.replies).toEqual([]);
      expect(redelivery.q.acked).toHaveLength(1);
      expect(redelivery.q.nacked).toEqual([]);
      // The same disposition as a refused Vercel replay: settled, and not a strike
      // against the session's consecutive-failure guard.
      expect(redelivery.s.session.failure_count).toBe(0);
      expect(redelivery.s.statusHistory.at(-1)).toBe("error");
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test(
    "a provider cut off before its first event is already recorded, so the redelivery is refused",
    async () => {
      const ledger = ledgerFence();
      const cutOff: QueryFn = () =>
        // biome-ignore lint/correctness/useYield: the worker loses the provider before its first event
        (async function* () {
          throw new Error("worker lost the provider stream");
        })() as never;

      const first = await deliver(ledger.fence, cutOff);
      expect(first.providerCalls).toBe(1);
      expect(ledger.calls).toEqual(["refuse", "record"]);

      const redelivery = await deliver(ledger.fence, replyingProvider);
      expect(redelivery.providerCalls).toBe(0);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test(
    "a CLI that never started gives its record back, so its durable retry still runs",
    async () => {
      const ledger = ledgerFence();
      const failureStore = retryingFailureStore();
      const failsToStart: QueryFn = () =>
        // biome-ignore lint/correctness/useYield: the CLI never starts, so it emits nothing
        (async function* () {
          throw new Error("spawn failed: claude");
        })() as never;

      const first = await deliver(ledger.fence, failsToStart, { turnFailureStore: failureStore });
      expect(ledger.calls).toEqual(["refuse", "record", "retract"]);
      expect(first.q.nacked).toHaveLength(1);

      const retry = await deliver(ledger.fence, replyingProvider, { turnFailureStore: failureStore });
      expect(retry.providerCalls).toBe(1);
      expect(retry.replies.map((m) => (m.content as { text?: string }).text)).toEqual(["the answer"]);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test(
    "a run whose start could not be recorded is never launched",
    async () => {
      const ledger = ledgerFence({ recordFails: true });

      const delivery = await deliver(ledger.fence, replyingProvider);

      expect(ledger.calls).toEqual(["refuse", "record"]);
      expect(delivery.providerCalls).toBe(0);
      expect(delivery.replies).toEqual([]);
      expect(delivery.s.statusHistory.at(-1)).toBe("error");
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test("a row left unlatched after this call's latch missed is not taken as recorded", async () => {
    // The latch missed, and by the follow-up read the row is unclaimed and
    // unlatched again (it changed between the two statements): nothing proves
    // the run is on record, so the launch is refused.
    const pool = {
      async query(sql: string) {
        if (sql.includes("UPDATE sandbox_turn_admissions")) return { rows: [], rowCount: 0 };
        return { rows: [{ claimed: false, admitted: false }], rowCount: 1 };
      },
    } as never;

    await expect(
      createRuntimeServerReplayFence(pool).recordProviderRun({ sessionId: SESSION_ID, turnId: MESSAGE_ID }),
    ).rejects.toThrow("the turn's row changed while it was being recorded");
  });
});
