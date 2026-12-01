/**
 * Pause while the chat's first message is still waiting to start.
 *
 * The interrupt route counts the press, then aborts live controllers, then
 * writes `interrupted`. A worker that picks the message up between the count
 * and that write registers its turn after the abort missed it and still reads
 * the session as `queued`. The message's Stop count from accept time is what
 * tells the worker the user already paused it. Kept focused so this contract
 * runs independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import { AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION } from "../../agent/session.ts";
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

const COUNT_AT_ACCEPT = 2;

async function runFirstMessage(input: { pausedBeforePickup: boolean; stoppedTurnStillUnwinding?: boolean }) {
  const s = fakeStore();
  s.messages.push({
    id: MESSAGE_ID,
    session_id: SESSION_ID,
    seq: 1,
    role: "user",
    message_type: "message",
    content: { type: "message", role: "user", text: "Build me a site" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  } as (typeof s.messages)[number]);
  // The press is counted; the route's `interrupted` write has not landed yet.
  s.session.status = "queued";
  s.session.provider_options = {
    [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: COUNT_AT_ACCEPT + (input.pausedBeforePickup ? 1 : 0),
  };

  const interruptRegistry = createAgentInterruptRegistry();
  let unregisterStopped: (() => void) | null = null;
  if (input.stoppedTurnStillUnwinding) {
    // An earlier turn the user stopped still holds its registration on this worker.
    unregisterStopped = interruptRegistry.registerTaskTurn(
      TASK_ID,
      SESSION_ID,
      new AbortController(),
      Promise.resolve(),
    );
    expect(interruptRegistry.interrupt(SESSION_ID)).toBe(true);
  }

  const q = fakeQueue();
  let providerRuns = 0;
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    interruptRegistry,
    resolvePrompt: async () => "Build me a site",
    providerRegistry: {
      select: () => ({
        id: "claude",
        run: () => {
          providerRuns += 1;
          return {
            events: (async function* () {
              yield { type: "session.started", provider: "claude", providerSessionId: null } as const;
              yield { type: "session.completed" } as const;
            })(),
            async interrupt() {},
          };
        },
      }),
    },
    pollMs: 5,
    useVercelSandbox: false,
  });
  const job = payloadJob({
    sessionId: SESSION_ID,
    taskId: TASK_ID,
    messageId: MESSAGE_ID,
    acceptedAtStopGeneration: COUNT_AT_ACCEPT,
  });
  q.manager.enqueue(job);
  worker.start();
  let deferredWhileUnwinding = false;
  if (input.stoppedTurnStillUnwinding) {
    await waitFor(() => q.deferred.length >= 1, 15_000);
    deferredWhileUnwinding = providerRuns === 0;
    unregisterStopped?.();
  }
  await waitFor(() => worker.processed >= 1 || q.acked.length >= 1, 15_000);
  await worker.stop();
  return { providerRuns, deferredWhileUnwinding, statusHistory: s.statusHistory, acked: q.acked, jobId: job.id };
}

describe("Pause on a first message that has not started", () => {
  test("a Pause pressed before the worker reads the session cancels the message", async () => {
    const result = await runFirstMessage({ pausedBeforePickup: true });
    expect(result.providerRuns).toBe(0);
    expect(result.statusHistory).not.toContain("running");
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("without a Pause since it was sent, the first message runs", async () => {
    const result = await runFirstMessage({ pausedBeforePickup: false });
    expect(result.providerRuns).toBe(1);
    expect(result.statusHistory).toContain("running");
  }, 30_000);

  test("a message sent after Pause waits for the stopped turn instead of being dropped", async () => {
    const result = await runFirstMessage({ pausedBeforePickup: false, stoppedTurnStillUnwinding: true });
    expect(result.deferredWhileUnwinding).toBe(true);
    expect(result.providerRuns).toBe(1);
  }, 30_000);
});
