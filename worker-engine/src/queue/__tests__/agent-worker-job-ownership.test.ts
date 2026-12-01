/**
 * During a release the draining worker and the new worker overlap. A job the
 * other worker still holds is handed back, delayed, and never started here; a
 * job this worker holds is released once its turn is done.
 */
import { describe, expect, test } from "bun:test";
import { JOB_OWNED_ELSEWHERE_DEFER_MS } from "../agent-worker.ts";
import type { JobOwnershipLock } from "../job-ownership-lock.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  createAgentWorker,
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

function recordingLock(held: boolean) {
  const calls: string[] = [];
  const lock: JobOwnershipLock = {
    hold: async (jobId) => {
      calls.push(`hold:${jobId}`);
      return held;
    },
    release: async (jobId) => {
      calls.push(`release:${jobId}`);
    },
  };
  return { lock, calls };
}

function workerWith(jobOwnership: JobOwnershipLock, onProviderStart: () => void) {
  const s = fakeStore();
  // A turn Stop already settled: the worker acks it without a provider call.
  s.session.status = "interrupted";
  // The real queue honours the defer delay; the fake would hand the job straight back.
  const q = fakeQueue({ requeueOnDefer: false });
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    resolvePrompt: async () => "prompt",
    providerRegistry: {
      select: () => ({
        id: "claude",
        run: () => {
          onProviderStart();
          throw new Error("must not start a provider");
        },
      }),
    },
    jobOwnership,
    pollMs: 5,
    useVercelSandbox: false,
  });
  return { worker, q };
}

describe("agent worker job ownership", () => {
  test("hands back a job another live worker holds, delayed, without starting it", async () => {
    const { lock, calls } = recordingLock(false);
    let providerStarted = false;
    const { worker, q } = workerWith(lock, () => {
      providerStarted = true;
    });
    const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    await q.manager.enqueue(job);

    worker.start();
    await waitFor(() => q.deferred.length >= 1, 2_000);
    await worker.stop();

    expect(q.deferred).toEqual([job.id]);
    expect(q.deferDelays).toEqual([JOB_OWNED_ELSEWHERE_DEFER_MS]);
    expect(q.acked).toEqual([]);
    expect(q.nacked).toEqual([]);
    expect(providerStarted).toBe(false);
    expect(worker.processed).toBe(0);
    // Never held here, so never released here.
    expect(calls).toEqual([`hold:${job.id}`]);
  });

  test("a lock error fails closed the same way", async () => {
    const lock: JobOwnershipLock = {
      hold: async () => {
        throw new Error("lock session gone");
      },
      release: async () => {},
    };
    const { worker, q } = workerWith(lock, () => {});
    const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    await q.manager.enqueue(job);

    worker.start();
    await waitFor(() => q.deferred.length >= 1, 2_000);
    await worker.stop();

    expect(q.deferred).toEqual([job.id]);
    expect(q.acked).toEqual([]);
  });

  test("holds a job for its turn and releases it after the turn settles", async () => {
    const { lock, calls } = recordingLock(true);
    const { worker, q } = workerWith(lock, () => {});
    const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    await q.manager.enqueue(job);

    worker.start();
    await waitFor(() => calls.includes(`release:${job.id}`), 2_000);
    await worker.stop();

    expect(q.acked).toEqual([job.id]);
    expect(q.deferred).toEqual([]);
    expect(calls).toEqual([`hold:${job.id}`, `release:${job.id}`]);
  });
});
