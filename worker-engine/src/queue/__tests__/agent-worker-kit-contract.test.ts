import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import { AGENT_TURN_ABORT_REASONS } from "../agent-turn-abort-disposition.ts";
import {
  agentWorkerArtifactsRoot,
  contractEnforcingQuarantine,
  createAgentWorker,
  DEFERRED_TEST_DRAIN_TIMEOUT_MS,
  fakeBus,
  fakeQueue,
  fakeStore,
  hostRuntimeOverrideForPlainUnitWorker,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  type QuarantineContractRecord,
  stopLeakedWorkers,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

let automaticStopCalls = 0;

function createIdleWorker() {
  const queue = fakeQueue();
  const store = fakeStore();
  const bus = fakeBus();
  return createAgentWorker({
    queue: queue.manager as never,
    store: store.store,
    bus: bus.bus,
    resolvePrompt: async () => "unused",
    pollMs: 5,
  });
}

describe("agent-worker test kit leak guard", () => {
  test("leaves a started worker for the installed hook", () => {
    const worker = createIdleWorker();
    const stop = worker.stop.bind(worker);
    worker.stop = async (options) => {
      automaticStopCalls += 1;
      await stop(options);
    };

    worker.start();
  });

  test("the installed hook stopped the worker from the preceding case", () => {
    expect(automaticStopCalls).toBe(1);
  });

  test("reports a worker whose stop never settles instead of hanging the test process", async () => {
    const worker = createIdleWorker();
    worker.stop = () => new Promise<void>(() => undefined);
    const startedAt = performance.now();

    await expect(stopLeakedWorkers()).rejects.toThrow("agent worker #");

    expect(performance.now() - startedAt).toBeLessThan(DEFERRED_TEST_DRAIN_TIMEOUT_MS + 2_000);
  });
});

test("shared fixtures use one runner-owned artifacts root", () => {
  const artifactsRoot = agentWorkerArtifactsRoot();

  expect(artifactsRoot.startsWith(join(tmpdir(), "agent-worker-artifacts-"))).toBe(true);
  expect(agentWorkerArtifactsRoot()).toBe(artifactsRoot);
  expect(fakeStore().session.cwd_path).toBe(join(artifactsRoot, TASK_ID));
});

test("contractEnforcingQuarantine preserves a pending destroy when its marker fails", async () => {
  const record: QuarantineContractRecord = {
    attempts: 0,
    destroyModes: [],
    markerFailures: 0,
  };
  const quarantine = contractEnforcingQuarantine(record, { destroyed: false });

  const result = await quarantine(null as never, {
    markQuarantined: async () => {
      throw new Error("marker failed");
    },
  });

  expect(result).toEqual({ destroyed: false });
  expect(record.markerFailures).toBe(1);
});

test("plain agent-worker unit helpers pin host runtime while sandbox tests keep the config flag", () => {
  expect(
    hostRuntimeOverrideForPlainUnitWorker({
      queue: null as never,
      store: null as never,
      bus: null as never,
      resolvePrompt: async () => "",
    }),
  ).toEqual({ useVercelSandbox: false });
  expect(
    hostRuntimeOverrideForPlainUnitWorker({
      queue: null as never,
      store: null as never,
      bus: null as never,
      resolvePrompt: async () => "",
      sandboxLeaseManager: null as never,
    }),
  ).toEqual({});
  expect(
    hostRuntimeOverrideForPlainUnitWorker({
      queue: null as never,
      store: null as never,
      bus: null as never,
      resolvePrompt: async () => "",
      useVercelSandbox: true,
    }),
  ).toEqual({});
});

test("the shared worker kit reads no settlement row without claiming it", async () => {
  const queue = fakeQueue();
  const store = fakeStore();
  const bus = fakeBus();
  const interrupts = createAgentInterruptRegistry();
  let claimCalls = 0;
  let providerCalls = 0;
  const worker = createAgentWorker({
    queue: queue.manager as never,
    store: store.store,
    bus: bus.bus,
    pool: {
      query: async () => ({ rowCount: 0, rows: [] }),
    } as never,
    claimSettlementResume: async () => {
      claimCalls += 1;
      return { claim: "not_settling" };
    },
    markSettlementPending: async () => false,
    resolvePrompt: async () => "stop during boot",
    seedWorkspace: async () => {
      interrupts.interrupt(store.session.id);
      throw AGENT_TURN_ABORT_REASONS.UserStop;
    },
    queryFn: async function* () {
      providerCalls += 1;
      yield { type: "system", subtype: "init", session_id: "provider-session" } as never;
      yield { type: "result", subtype: "success", result: "done" } as never;
    },
    interruptRegistry: interrupts,
    pollMs: 5,
  });

  queue.manager.enqueue(payloadJob({ sessionId: store.session.id, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  try {
    await waitFor(() => queue.acked.length === 1, 2_000);
  } finally {
    await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
  }

  expect(queue.acked).toHaveLength(1);
  expect(store.session.status).toBe("interrupted");
  expect(providerCalls).toBe(0);
  expect(claimCalls).toBe(0);
});
