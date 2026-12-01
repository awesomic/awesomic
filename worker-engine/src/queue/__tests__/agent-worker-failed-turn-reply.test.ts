/**
 * A failed turn keeps the replies the person watched arrive, except in a
 * human-briefing chat: there a reply reaches the customer only through the
 * brief's settlement parse, never as raw text. Kept focused so this contract
 * runs independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import type { RunAgentTurnResult } from "../../agent/loop.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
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

async function committedAfterFailedTurn(purpose: "human_briefing" | undefined) {
  const s = fakeStore();
  if (purpose) s.session.purpose = purpose;
  const q = fakeQueue();
  const commits: Array<{ texts: string[]; mode: unknown }> = [];
  const reply: AgentEventEnvelope = {
    id: crypto.randomUUID(),
    session_id: SESSION_ID,
    seq: 2,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text: '{"brief": half' },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    resolvePrompt: async () => "Brief a designer for my landing page",
    commitTurnProviderReply: async ({ messages, receipt }) => {
      commits.push({
        texts: messages.map((m) => (m.content.type === "message" ? m.content.text : "")),
        mode: receipt.projectFiles?.mode,
      });
    },
    runAgentTurn: () =>
      ({
        events: (async function* () {
          yield reply;
        })(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: new Error("Provider command exit is indeterminate"),
          usage: null,
          budgetPaused: false,
          settlement: {
            productOutcome: "failed",
            safetyGuardOutcome: "clear",
            providerOperational: { observed: true, runStarted: true, failureKind: null },
          },
          touchedFiles: [],
          turnContextTokens: null,
        }),
      }) satisfies RunAgentTurnResult,
    pollMs: 5,
  });

  q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  try {
    await waitFor(() => worker.processed >= 1 || q.nacked.length >= 1, 2_000);
  } finally {
    await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
  }
  return commits;
}

describe("a failed turn's streamed replies", () => {
  test("are stored with the failed receipt", async () => {
    expect(await committedAfterFailedTurn(undefined)).toEqual([{ texts: ['{"brief": half'], mode: "failed" }]);
  });

  test("never store a human-briefing chat's raw reply", async () => {
    expect(await committedAfterFailedTurn("human_briefing")).toEqual([{ texts: [], mode: "failed" }]);
  });
});
