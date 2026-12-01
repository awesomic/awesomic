/**
 * Pause, then send again before the stopped turn has settled.
 *
 * The send is accepted as a queued follow-up while the stopped turn unwinds
 * (about 12 s live). By the time the worker reaches it, the session reads
 * `interrupted`, which is also how a follow-up the Stop cancelled looks. The
 * follow-up carries the session's durable Stop count from accept time: a Stop
 * pressed after that cancels it, one pressed before it does not. Kept focused
 * so this contract runs independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import { AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION } from "../../agent/session.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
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
  USER_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

/** Stop count when the follow-up was queued behind the running turn. */
const COUNT_BEFORE_STOP = 4;

interface Scenario {
  /** Sent after the Stop press, or queued before it. */
  sentAfterStop: boolean;
  /** The stopped turn still holds its registration on this worker when the follow-up is picked up. */
  stoppedTurnStillUnwinding: boolean;
  /** The user pressed Stop again before the follow-up started. */
  stoppedAgain?: boolean;
  /** The user pressed Stop again after the worker admitted the follow-up, during turn setup. */
  stoppedDuringSetup?: boolean;
}

async function runFollowUp(scenario: Scenario) {
  const s = fakeStore();
  const envelope = (seq: number, content: AgentEventEnvelope["content"], role: "user" | "system") =>
    ({
      id: randomUUID(),
      session_id: SESSION_ID,
      seq,
      role,
      message_type: content.type === "lifecycle" ? "lifecycle" : "message",
      content,
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    }) as AgentEventEnvelope;
  s.messages.push(envelope(1, { type: "message", role: "user", text: "Run sleep 60" }, "user"));
  // The interrupt route counted the press durably before aborting the turn.
  const stopCount = COUNT_BEFORE_STOP + 1 + (scenario.stoppedAgain ? 1 : 0);
  s.session.provider_options = { [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: stopCount };

  // A fresh registry, as after a worker restart: nothing in memory says a Stop happened.
  const interruptRegistry = createAgentInterruptRegistry();
  let unregisterStopped: (() => void) | null = null;
  if (scenario.stoppedTurnStillUnwinding) {
    // Not settled yet: the session still reads `running` until the stopped turn's terminal write.
    s.session.status = "running";
    unregisterStopped = interruptRegistry.registerTaskTurn(
      TASK_ID,
      SESSION_ID,
      new AbortController(),
      Promise.resolve(),
    );
    expect(interruptRegistry.interrupt(SESSION_ID)).toBe(true);
  } else {
    s.session.status = "interrupted";
    s.messages.push(envelope(2, { type: "lifecycle", status: "interrupted" }, "system"));
  }
  let stoppedTurnSettled = !scenario.stoppedTurnStillUnwinding;
  const settleStoppedTurn = async () => {
    if (stoppedTurnSettled) return;
    stoppedTurnSettled = true;
    await s.store.setStatus(SESSION_ID, "interrupted");
    unregisterStopped?.();
  };

  const q = fakeQueue();
  const bus = fakeBus();
  let providerRuns = 0;
  let providerStartedUnstopped = false;
  let stopReachedLiveTurn = false;
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: bus.bus,
    interruptRegistry,
    resolvePrompt: async () => "follow-up",
    // Runs after the admission check and before the provider starts.
    resolvePromptAttachments: async () => {
      if (scenario.stoppedDuringSetup) {
        // The interrupt route: count the press durably, then abort live controllers.
        s.session.provider_options = { [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: stopCount + 1 };
        stopReachedLiveTurn = interruptRegistry.interrupt(SESSION_ID);
      }
      return [];
    },
    providerRegistry: {
      select: () => ({
        id: "claude",
        run: (opts: { abortSignal: AbortSignal }) => {
          providerRuns += 1;
          providerStartedUnstopped ||= !opts.abortSignal.aborted;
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
    queuedUserMessage: "follow-up",
    queuedUserAuthor: { id: USER_ID, email: "riley@example.test", name: "Riley Smith", avatarUrl: null },
    acceptedAtStopGeneration: scenario.sentAfterStop ? COUNT_BEFORE_STOP + 1 : COUNT_BEFORE_STOP,
  });
  q.manager.enqueue(job);
  worker.start();
  let providerRunsBeforeSettle: number | null = null;
  if (scenario.stoppedTurnStillUnwinding) {
    // The follow-up must wait for the stopped turn instead of racing its terminal write.
    await waitFor(() => q.deferred.length >= 2, 15_000);
    providerRunsBeforeSettle = providerRuns;
    await settleStoppedTurn();
  }
  await waitFor(() => worker.processed >= 1 || q.acked.length >= 1, 15_000);
  await worker.stop();
  await settleStoppedTurn();
  const persisted = s.messages.some(
    (message) => message.role === "user" && message.content.type === "message" && message.content.text === "follow-up",
  );
  return {
    providerRuns,
    providerStartedUnstopped,
    stopReachedLiveTurn,
    providerRunsBeforeSettle,
    persisted,
    statusHistory: s.statusHistory,
    published: bus.published,
    acked: q.acked,
    jobId: job.id,
  };
}

describe("a follow-up around a Stop", () => {
  for (const stoppedTurnStillUnwinding of [false, true]) {
    const when = `stopped turn still unwinding: ${stoppedTurnStillUnwinding}`;

    test(`runs a message sent after Stop, with no in-memory Stop state (${when})`, async () => {
      const result = await runFollowUp({ sentAfterStop: true, stoppedTurnStillUnwinding });
      expect(result.providerRuns).toBe(1);
      expect(result.persisted).toBe(true);
      expect(result.statusHistory).toContain("running");
      expect(result.acked).toEqual([result.jobId]);
    }, 30_000);

    test(`drops a message queued before the Stop (${when})`, async () => {
      const result = await runFollowUp({ sentAfterStop: false, stoppedTurnStillUnwinding });
      expect(result.providerRuns).toBe(0);
      expect(result.persisted).toBe(false);
      expect(result.acked).toEqual([result.jobId]);
    }, 30_000);

    test(`Stop, resend, Stop again drops the resend (${when})`, async () => {
      const result = await runFollowUp({ sentAfterStop: true, stoppedTurnStillUnwinding, stoppedAgain: true });
      expect(result.providerRuns).toBe(0);
      expect(result.persisted).toBe(false);
      expect(result.acked).toEqual([result.jobId]);
    }, 30_000);
  }

  test("a Stop pressed after the worker admitted the follow-up stops that turn like any running turn", async () => {
    const result = await runFollowUp({
      sentAfterStop: true,
      stoppedTurnStillUnwinding: false,
      stoppedDuringSetup: true,
    });
    // The follow-up's controller is registered before the admission check, so the Stop aborts it:
    // the provider never gets a live signal and the turn settles interrupted, not completed.
    expect(result.stopReachedLiveTurn).toBe(true);
    expect(result.providerStartedUnstopped).toBe(false);
    expect(result.statusHistory.at(-1)).toBe("interrupted");
    expect(result.statusHistory).not.toContain("idle");
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("a message sent after Stop tells the open chat its turn is waiting as soon as it joins", async () => {
    // The open chat last heard the stopped turn's `interrupted`. Without a lifecycle of its
    // own, the follow-up read "Paused" in the header and "Stopped" on its card until the
    // provider started, minutes later on a cold sandbox (#4196).
    const result = await runFollowUp({ sentAfterStop: true, stoppedTurnStillUnwinding: true });
    const userAt = result.published.findIndex(
      (event) => event.role === "user" && event.content.type === "message" && event.content.text === "follow-up",
    );
    expect(userAt).toBeGreaterThanOrEqual(0);
    const next = result.published[userAt + 1];
    expect(next?.content).toEqual({ type: "lifecycle", status: "queued" });
    expect(next?.seq).toBe((result.published[userAt]?.seq ?? 0) + 1);
  }, 30_000);

  test("a message sent after Stop starts only after the stopped turn's terminal write", async () => {
    const result = await runFollowUp({ sentAfterStop: true, stoppedTurnStillUnwinding: true });
    expect(result.providerRunsBeforeSettle).toBe(0);
    // The stopped turn's `interrupted` lands first; the follow-up's `running` comes after it,
    // and nothing puts the session back to `interrupted` afterwards.
    const stoppedWrite = result.statusHistory.indexOf("interrupted");
    const followUpStart = result.statusHistory.indexOf("running");
    expect(stoppedWrite).toBeGreaterThanOrEqual(0);
    expect(followUpStart).toBeGreaterThan(stoppedWrite);
    expect(result.statusHistory.lastIndexOf("interrupted")).toBe(stoppedWrite);
  }, 30_000);
});
