import { describe, expect, test } from "bun:test";
import { AgentTurnAdmissionStartingError } from "../../shared/errors.ts";
import { type AgentTurnStartupReadiness, createAgentTurnStartupAdmission } from "../agent-turn-startup-admission.ts";

const mainSource = await Bun.file(new URL("../../main.ts", import.meta.url)).text();

function deferred(): { promise: Promise<void>; reject(error: Error): void; resolve(): void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject, resolve };
}

describe("agent-turn startup admission", () => {
  test("main routes HTTP, queue, and worker startup through the composed admission owner", () => {
    expect(mainSource).toContain("agentTurnStartupAdmission.assertCanEnqueue();");
    expect(mainSource).toContain("runtimeAdmissionReady: () => agentTurnStartupAdmission?.isReady() ?? false");
    expect(mainSource).toContain("agentTurnStartupAdmission = createAgentTurnStartupAdmission({");
    expect(mainSource).toContain("await agentTurnStartupAdmission.startWhenReady()");
    expect(mainSource).toContain(
      'log.error("v2 agent worker admission remains closed", { error: formatErrorChain(error) });',
    );
  });

  test("keeps old jobs unclaimed and HTTP admission retryable until readiness passes", async () => {
    const gate = deferred();
    let ready = false;
    const claimedJobs: string[] = [];
    const readiness: AgentTurnStartupReadiness = {
      assertReady() {
        if (!ready) throw new Error("runtime not ready");
      },
      isReady: () => ready,
      waitUntilReady: () => gate.promise,
    };
    const admission = createAgentTurnStartupAdmission({
      isShuttingDown: () => false,
      isEnqueueClosed: () => false,
      readiness,
      startWorker: () => claimedJobs.push("old-redis-job"),
    });

    const startup = admission.startWhenReady();
    await Promise.resolve();

    expect(admission.isReady()).toBe(false);
    expect(() => admission.assertCanEnqueue()).toThrow(AgentTurnAdmissionStartingError);
    expect(claimedJobs).toEqual([]);

    ready = true;
    gate.resolve();
    expect(await startup).toBe(true);
    expect(claimedJobs).toEqual(["old-redis-job"]);
    expect(admission.isReady()).toBe(true);
    expect(() => admission.assertCanEnqueue()).not.toThrow();
  });

  test("keeps the worker stopped and admission retryable when the readiness circuit opens", async () => {
    const circuit = new Error("readiness circuit open");
    let workerStarts = 0;
    const readiness: AgentTurnStartupReadiness = {
      assertReady() {
        throw circuit;
      },
      isReady: () => false,
      waitUntilReady: () => Promise.reject(circuit),
    };
    const admission = createAgentTurnStartupAdmission({
      isShuttingDown: () => false,
      isEnqueueClosed: () => false,
      readiness,
      startWorker: () => {
        workerStarts += 1;
      },
    });

    await expect(admission.startWhenReady()).rejects.toBe(circuit);
    expect(workerStarts).toBe(0);
    expect(admission.isReady()).toBe(false);
    expect(() => admission.assertCanEnqueue()).toThrow(AgentTurnAdmissionStartingError);
  });

  test("does not start the worker after shutdown closes admission", async () => {
    let workerStarts = 0;
    const admission = createAgentTurnStartupAdmission({
      isShuttingDown: () => true,
      isEnqueueClosed: () => true,
      readiness: null,
      startWorker: () => {
        workerStarts += 1;
      },
    });

    expect(await admission.startWhenReady()).toBe(false);
    expect(workerStarts).toBe(0);
    expect(() => admission.assertCanEnqueue()).toThrow("closed for shutdown");
  });

  test("readiness that passes during the shutdown grace never starts the worker", async () => {
    // SIGTERM arrives while readiness is still pending; readiness then passes
    // inside the grace. Starting the worker there would claim a queued job the
    // stopping worker then aborts.
    const gate = deferred();
    let workerStarts = 0;
    const admission = createAgentTurnStartupAdmission({
      isShuttingDown: () => true,
      isEnqueueClosed: () => false,
      readiness: { assertReady() {}, isReady: () => true, waitUntilReady: () => gate.promise },
      startWorker: () => {
        workerStarts += 1;
      },
    });

    const startup = admission.startWhenReady();
    gate.resolve();

    expect(await startup).toBe(false);
    expect(workerStarts).toBe(0);
  });

  test("a worker that started before shutdown keeps accepting messages until the grace ends", async () => {
    let shuttingDown = false;
    let enqueueClosed = false;
    const admission = createAgentTurnStartupAdmission({
      isShuttingDown: () => shuttingDown,
      isEnqueueClosed: () => enqueueClosed,
      readiness: null,
      startWorker: () => undefined,
    });
    expect(await admission.startWhenReady()).toBe(true);

    shuttingDown = true;
    expect(() => admission.assertCanEnqueue()).not.toThrow();

    enqueueClosed = true;
    expect(() => admission.assertCanEnqueue()).toThrow("closed for shutdown");
  });
});
