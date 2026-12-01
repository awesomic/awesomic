/**
 * A Stop that lands after the worker picked a turn up but before it wrote `running`.
 *
 * The delivery guard reads the session at pickup; the turn start is written later. A start that
 * ignored what changed in between revived the stopped turn: the chat showed the agent working
 * again after the person pressed Stop, and the turn kept spending. The start is a compare-and-set on the turn as it was
 * picked up (claim nonce, Stop count). The settle that follows a lost start is a compare-and-set on
 * the claim alone, because a Stop counts itself before it settles anything. Kept focused so
 * this contract runs independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import {
  AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION,
  AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
} from "../../agent/session.ts";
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
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

/** What lands on the session between pickup and the turn start. */
type AfterPickup =
  /** The Stop counted the press; its abort has not reached this worker yet. */
  | "stop_recorded"
  /** The Stop found no live controller and settled the queued turn itself. */
  | "stop_settled"
  /** A newer claim reused the session: same status, new nonce. */
  | "newer_claim"
  /** A question resume: enqueued while `awaiting_user`, then moved to `running`. */
  | "question_resumed"
  /** A queued answer envelope must survive the initial-delivery stale check. */
  | "queued_answer_resume"
  /** The Stop is under way, and a new message claims the session once the start has lost. */
  | "stop_then_newer_claim"
  /** The Stop is under way, and a Stop on another path settled the turn before this one wrote. */
  | "stop_then_settled"
  | "nothing";

async function runTurn(afterPickup: AfterPickup) {
  const s = fakeStore();
  s.session.status = afterPickup === "question_resumed" ? "awaiting_user" : "queued";
  s.session.provider_options = {
    [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: "claim-1",
    [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: 2,
  };
  if (afterPickup === "queued_answer_resume") {
    const answer: AgentEventEnvelope = {
      id: "answer-1",
      session_id: SESSION_ID,
      seq: 2,
      role: "user",
      message_type: "agent_answer",
      content: {
        type: "agent_answer",
        questionId: "question-1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "Blue",
      },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    s.messages.push(answer);
  }
  const pickup = s.store.getById.bind(s.store);
  let pickedUp = false;
  const stopsAfterPickup = afterPickup === "stop_then_newer_claim" || afterPickup === "stop_then_settled";
  if (stopsAfterPickup) {
    // The Stop counts the press after this worker read the session, so the start loses on it
    // and the settle runs. The session then moves again, inside the settle's own
    // compare-and-set — the window a read-then-settle worker would get wrong.
    s.hooks.beforeFinalize = (call) => {
      if (call !== 1) return;
      if (afterPickup === "stop_then_newer_claim") {
        s.session.provider_options = {
          ...s.session.provider_options,
          [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: "claim-2",
        };
      } else {
        s.session.status = "interrupted";
      }
    };
  }
  s.store.getById = async () => {
    const snapshot = await pickup();
    if (!pickedUp) {
      pickedUp = true;
      // A fresh object: the fake's snapshot shares `provider_options` with the live session.
      const options = s.session.provider_options;
      if (afterPickup === "stop_recorded" || stopsAfterPickup) {
        s.session.provider_options = { ...options, [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: 3 };
      } else if (afterPickup === "stop_settled") {
        s.session.provider_options = { ...options, [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: 3 };
        s.session.status = "interrupted";
      } else if (afterPickup === "question_resumed") {
        s.session.status = "running";
      } else if (afterPickup === "newer_claim") {
        s.session.provider_options = { ...options, [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: "claim-2" };
      }
    }
    return snapshot;
  };

  const q = fakeQueue();
  let providerRuns = 0;
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    interruptRegistry: createAgentInterruptRegistry(),
    resolvePrompt: async () => "do the thing",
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
    messageId: afterPickup === "queued_answer_resume" ? "answer-1" : MESSAGE_ID,
  });
  q.manager.enqueue(job);
  worker.start();
  await waitFor(() => worker.processed >= 1 || q.acked.length >= 1, 15_000);
  await worker.stop();
  return { providerRuns, statusHistory: s.statusHistory, acked: q.acked, jobId: job.id };
}

describe("a turn start fenced on the session the worker picked up", () => {
  test("a Stop recorded after pickup keeps the turn from starting and settles it as stopped", async () => {
    const result = await runTurn("stop_recorded");
    expect(result.providerRuns).toBe(0);
    expect(result.statusHistory).not.toContain("running");
    expect(result.statusHistory).toEqual(["interrupted"]);
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("a Stop that already settled the turn is not revived, and not settled twice", async () => {
    const result = await runTurn("stop_settled");
    expect(result.providerRuns).toBe(0);
    expect(result.statusHistory).toEqual([]);
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("a newer claim on the same session is left to its own delivery", async () => {
    const result = await runTurn("newer_claim");
    expect(result.providerRuns).toBe(0);
    expect(result.statusHistory).toEqual([]);
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("a question resume whose session moved to running after pickup still runs", async () => {
    const result = await runTurn("question_resumed");
    expect(result.providerRuns).toBe(1);
    expect(result.statusHistory[0]).toBe("running");
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("a queued question answer starts through the worker delivery path", async () => {
    const result = await runTurn("queued_answer_resume");
    expect(result.providerRuns).toBe(1);
    expect(result.statusHistory[0]).toBe("running");
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("an untouched claim starts and runs as before", async () => {
    const result = await runTurn("nothing");
    expect(result.providerRuns).toBe(1);
    expect(result.statusHistory[0]).toBe("running");
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);
});

describe("the settle that follows a lost start", () => {
  test("a new claim landing between the start and the settle is not ended by this worker", async () => {
    const result = await runTurn("stop_then_newer_claim");
    expect(result.providerRuns).toBe(0);
    // The new turn's session is never marked interrupted, and no lifecycle row is appended to it.
    expect(result.statusHistory).toEqual([]);
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);

  test("a turn another path settled in between is not settled twice", async () => {
    const result = await runTurn("stop_then_settled");
    expect(result.providerRuns).toBe(0);
    // `interrupted` was already the session's state; this worker writes no second terminal row.
    expect(result.statusHistory).toEqual([]);
    expect(result.acked).toEqual([result.jobId]);
  }, 30_000);
});

describe("a queued follow-up whose message cannot be saved", () => {
  test("never takes the session, so no turn is left running without an owner", async () => {
    const s = fakeStore();
    s.session.status = "idle";
    const q = fakeQueue();
    let providerRuns = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: fakeBus().bus,
      resolvePrompt: async () => "",
      providerRegistry: {
        select: () => ({
          id: "claude",
          run: () => {
            providerRuns += 1;
            throw new Error("the provider must not run");
          },
        }),
      },
      pollMs: 5,
      useVercelSandbox: false,
    });
    // No author: the follow-up's user row cannot be written.
    q.manager.enqueue(
      payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID, queuedUserMessage: "and then" }),
    );
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 15_000);
    await worker.stop();

    expect(providerRuns).toBe(0);
    expect(s.messages.some((message) => message.role === "user")).toBe(false);
    // The session stays as the prior turn settled it: `running` would name a turn nobody owns.
    expect(s.statusHistory).not.toContain("running");
    expect(s.session.status).toBe("idle");
  }, 30_000);
});
