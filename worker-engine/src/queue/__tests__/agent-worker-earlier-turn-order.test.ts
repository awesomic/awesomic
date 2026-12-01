/**
 * A chat answers its messages in the order it accepted them, even when a deferral reorders the queue.
 *
 * Production 2026-11-05: a project-chat post's turn claimed the chat, then a project-VM drain sent
 * its job back to the queue with a delay, leaving the chat `queued` under that claim. A second
 * post, accepted later, was picked up in between, took the claim and ran. The first post then ran
 * last, after a newer user row, so its settlement could never end the chat: it stayed `running`
 * until the orphan sweep marked it failed. Here the later delivery waits instead, before any
 * sandbox, provider, or transcript work.
 */

import { describe, expect, test } from "bun:test";
import type { QueueManager } from "../queue-manager.ts";
import type { QueueJob } from "../types.ts";
import {
  createAgentWorker,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  SESSION_ID,
  TASK_ID,
  USER_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

const EARLIER_POST = "00000000-0000-4000-8000-0000000000e1";
const LATER_POST = "00000000-0000-4000-8000-0000000000e2";

function postJob(messageId: string, text: string): QueueJob {
  return {
    id: messageId,
    run_id: SESSION_ID,
    session_key: `agent:${SESSION_ID}`,
    priority: "normal",
    payload: {
      kind: "agent_turn",
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      messageId,
      queuedUserMessage: text,
      queuedUserAuthor: { id: USER_ID },
      acceptedAtStopGeneration: 0,
    },
    created_at: new Date(),
  };
}

describe("a later delivery and the chat's earlier deferred turn", () => {
  test("the later delivery waits while the chat's claim names an earlier turn still in the queue", async () => {
    const s = fakeStore("claude");
    // The earlier post's pickup claimed the chat; its drain deferral restored `queued`.
    s.session.status = "queued";
    s.session.provider_options = { studio_turn_claim_message_id: EARLIER_POST };
    const q = fakeQueue({ requeueOnDefer: false });
    q.delayed.push(postJob(EARLIER_POST, "A correction from the other chat"));
    let providerRuns = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: fakeBus().bus,
      resolvePrompt: async () => "unused",
      runAgentTurn: () => {
        providerRuns += 1;
        throw new Error("the later delivery must not reach the provider");
      },
      pollMs: 5,
    });

    q.manager.enqueue(postJob(LATER_POST, "One more rule"));
    worker.start();
    try {
      await waitFor(() => q.deferred.includes(LATER_POST), 5_000);
    } finally {
      await worker.stop();
    }

    expect(q.deferDelays).toEqual([1_000]);
    expect(q.acked).toEqual([]);
    expect(q.nacked).toEqual([]);
    expect(providerRuns).toBe(0);
    // Nothing of the later post was written, and the earlier turn still owns the chat.
    expect(s.messages.some((message) => message.id === LATER_POST)).toBe(false);
    expect(s.session.status).toBe("queued");
    expect(s.session.provider_options).toEqual({ studio_turn_claim_message_id: EARLIER_POST });
  }, 15_000);
});
