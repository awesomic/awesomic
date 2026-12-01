import { describe, expect, test } from "bun:test";
import { AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION } from "../../agent/session.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import {
  decideQueuedDelivery,
  earlierQueuedDelivery,
  queuedDeliveryNeedsTranscript,
} from "../queued-delivery-guard.ts";
import { STUDIO_CUT_CONTINUATION_MESSAGES } from "../studio-cut-continuation.ts";

const MESSAGE_ID = "message-1";

function lifecycle(content: AgentEventEnvelope["content"], parentId: string | null = null): AgentEventEnvelope {
  return {
    id: `lifecycle-${Math.random()}`,
    session_id: "session-1",
    seq: 1,
    role: "system",
    message_type: "lifecycle",
    content,
    parent_id: parentId,
    subagent_id: null,
    created_at: new Date(),
  };
}

function userMessage(id: string): AgentEventEnvelope {
  return {
    id,
    session_id: "session-1",
    seq: 1,
    role: "user",
    message_type: "message",
    content: { type: "message", role: "user", text: "hi" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function userAnswer(id: string, seq = 1): AgentEventEnvelope {
  return {
    ...userMessage(id),
    seq,
    message_type: "agent_answer",
    content: {
      type: "agent_answer",
      questionId: "question-1",
      selectedOptionIds: [],
      selectedOptions: [],
      text: "answer",
    },
  };
}

const userStop = lifecycle({ type: "lifecycle", status: "interrupted" });
const workerRestart = lifecycle({ type: "lifecycle", status: "interrupted", interrupt_reason: "worker_restart" });
const vmSessionLimit = lifecycle({
  type: "lifecycle",
  status: "interrupted",
  interrupt_reason: "project_vm_session_limit",
});

function session(status: "interrupted" | "queued" | "running" | "idle", stopCount = 0) {
  return { status, provider_options: { [AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION]: stopCount } } as const;
}

describe("decideQueuedDelivery", () => {
  test("a follow-up runs when no Stop was pressed after it was accepted, whatever the session status", () => {
    for (const status of ["interrupted", "idle", "running"] as const) {
      expect(
        decideQueuedDelivery({
          payload: { messageId: MESSAGE_ID, queuedUserMessage: "after Stop", acceptedAtStopGeneration: 3 },
          session: session(status, 3),
          attempts: 0,
          messages: [userStop],
        }),
      ).toEqual({ kind: "run" });
    }
  });

  test("a follow-up is dropped when a Stop was pressed after it was accepted", () => {
    expect(
      decideQueuedDelivery({
        payload: { messageId: MESSAGE_ID, queuedUserMessage: "before Stop", acceptedAtStopGeneration: 2 },
        session: session("interrupted", 3),
        attempts: 0,
        messages: [userStop],
      }),
    ).toEqual({ kind: "skip", reason: "skipping a queued message the user stopped" });
  });

  test("a worker-restart continuation runs, unless a Stop was pressed after the cut turn was picked up", () => {
    const payload = {
      messageId: MESSAGE_ID,
      queuedUserMessage: STUDIO_CUT_CONTINUATION_MESSAGES.worker_restart,
      acceptedAtStopGeneration: 4,
      continuesMessageId: "cut-turn",
    };
    const cutTurn = [userMessage("cut-turn"), workerRestart];
    expect(queuedDeliveryNeedsTranscript(payload, session("idle", 4))).toBe(true);
    expect(
      decideQueuedDelivery({ payload, session: session("interrupted", 4), attempts: 0, messages: cutTurn }),
    ).toEqual({ kind: "run" });
    // A redelivery after the continuation's own row was written still runs.
    expect(
      decideQueuedDelivery({
        payload,
        session: session("running", 4),
        attempts: 1,
        messages: [...cutTurn, userMessage(MESSAGE_ID)],
      }),
    ).toEqual({ kind: "run" });
    // The person's own message queued behind the cut turn ran first: it wins.
    expect(
      decideQueuedDelivery({
        payload,
        session: session("idle", 4),
        attempts: 0,
        messages: [...cutTurn, userMessage("their-follow-up")],
      }),
    ).toEqual({
      kind: "skip",
      reason: "superseded_by_user_message",
      fields: { message_id: MESSAGE_ID, latest_user_message_id: "their-follow-up" },
    });
    // Stop during the release drain: the lifecycle still says worker_restart,
    // but the Stop count moved past the one the cut turn was picked up at.
    expect(
      decideQueuedDelivery({ payload, session: session("interrupted", 5), attempts: 0, messages: cutTurn }),
    ).toEqual({ kind: "skip", reason: "skipping a queued message the user stopped" });
  });

  test("an answer given inside the cut turn does not cancel its continuation", () => {
    const base = { queuedUserMessage: STUDIO_CUT_CONTINUATION_MESSAGES.worker_restart, acceptedAtStopGeneration: 0 };
    // The cut turn asked a question and the person answered it before the release.
    expect(
      decideQueuedDelivery({
        payload: { ...base, messageId: MESSAGE_ID, continuesMessageId: "cut-turn" },
        session: session("interrupted"),
        attempts: 0,
        messages: [userMessage("cut-turn"), userAnswer("answer-1", 2), workerRestart],
      }),
    ).toEqual({ kind: "run" });
    // The cut turn is itself keyed by an answer row: the older typed message is not newer.
    expect(
      decideQueuedDelivery({
        payload: { ...base, messageId: MESSAGE_ID, continuesMessageId: "answer-1" },
        session: session("interrupted"),
        attempts: 0,
        messages: [userMessage("ask"), userAnswer("answer-1", 2), workerRestart],
      }),
    ).toEqual({ kind: "run" });
  });

  test("an unstamped delivery on a user-stopped session is still dropped, and still runs after a worker restart", () => {
    const payload = { messageId: MESSAGE_ID, queuedUserMessage: "older worker" };
    expect(
      decideQueuedDelivery({ payload, session: session("interrupted"), attempts: 0, messages: [userStop] }),
    ).toEqual({ kind: "skip", reason: "skipping interrupted agent session queue entry" });
    expect(
      decideQueuedDelivery({ payload, session: session("interrupted"), attempts: 0, messages: [workerRestart] }),
    ).toEqual({ kind: "run_after_studio_cut" });
  });

  test("a message queued behind a turn its project computer restarted under still runs, unlike after a Stop", () => {
    const payload = { messageId: MESSAGE_ID, queuedUserMessage: "older worker" };
    expect(
      decideQueuedDelivery({ payload, session: session("interrupted"), attempts: 0, messages: [vmSessionLimit] }),
    ).toEqual({ kind: "run_after_studio_cut" });
    expect(
      decideQueuedDelivery({
        payload,
        session: session("interrupted"),
        attempts: 0,
        messages: [vmSessionLimit, userStop],
      }),
    ).toEqual({ kind: "skip", reason: "skipping interrupted agent session queue entry" });
  });

  test("a retried delivery the interrupt route stopped is dropped", () => {
    expect(
      decideQueuedDelivery({
        payload: { messageId: MESSAGE_ID },
        session: session("interrupted"),
        attempts: 1,
        messages: [lifecycle({ type: "lifecycle", status: "interrupted" }, MESSAGE_ID)],
      }),
    ).toEqual({ kind: "skip", reason: "skipping stopped agent session queue entry" });
  });

  test("a retried question-answer turn stopped before it started is dropped, not revived", () => {
    // Stop parents its lifecycle row on the asking `message` turn, never on the
    // answer row the queued turn is keyed by.
    const answer: AgentEventEnvelope = {
      ...userMessage("answer-1"),
      seq: 3,
      message_type: "agent_answer",
      content: {
        type: "agent_answer",
        questionId: "question-1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "trends",
      },
    };
    const asked = userMessage(MESSAGE_ID);
    const stoppedAfterAnswer = { ...lifecycle({ type: "lifecycle", status: "interrupted" }, MESSAGE_ID), seq: 4 };
    const restartedAfterAnswer = { ...workerRestart, parent_id: MESSAGE_ID, seq: 4 };
    const stoppedBeforeAnswer = { ...lifecycle({ type: "lifecycle", status: "interrupted" }, MESSAGE_ID), seq: 2 };
    const decide = (messages: AgentEventEnvelope[]) =>
      decideQueuedDelivery({
        payload: { messageId: "answer-1" },
        session: session("interrupted"),
        attempts: 1,
        messages,
      });

    expect(decide([asked, answer, stoppedAfterAnswer])).toEqual({
      kind: "skip",
      reason: "skipping stopped agent session queue entry",
    });
    expect(decide([asked, answer, restartedAfterAnswer])).toEqual({ kind: "run" });
    expect(decide([asked, stoppedBeforeAnswer, answer])).toEqual({ kind: "run" });
  });

  test("a stale initial receipt behind a newer user turn is dropped; the latest one runs", () => {
    const messages = [userMessage(MESSAGE_ID), userMessage("message-2")];
    expect(
      decideQueuedDelivery({ payload: { messageId: MESSAGE_ID }, session: session("queued"), attempts: 0, messages }),
    ).toEqual({
      kind: "skip",
      reason: "skipping stale queued agent session delivery",
      fields: { message_id: MESSAGE_ID, latest_user_message_id: "message-2" },
    });
    expect(
      decideQueuedDelivery({ payload: { messageId: "message-2" }, session: session("queued"), attempts: 0, messages }),
    ).toEqual({ kind: "run" });
  });

  test("a queued answer resume is delivered while queued", () => {
    expect(
      decideQueuedDelivery({
        payload: { messageId: "answer-1" },
        session: session("queued"),
        attempts: 0,
        messages: [userMessage(MESSAGE_ID), userAnswer("answer-1", 2)],
      }),
    ).toEqual({ kind: "run" });
  });

  test("an older queued answer resume is dropped behind a newer user turn", () => {
    expect(
      decideQueuedDelivery({
        payload: { messageId: "answer-1" },
        session: session("queued"),
        attempts: 0,
        messages: [userMessage(MESSAGE_ID), userAnswer("answer-1", 2), userMessage("message-2")],
      }),
    ).toEqual({
      kind: "skip",
      reason: "skipping stale queued agent session delivery",
      fields: { message_id: "answer-1", latest_user_message_id: "message-2" },
    });
  });

  test("a stamped first message behind a newer user turn is dropped as stale, not run twice", () => {
    const messages = [userMessage(MESSAGE_ID), userMessage("message-2")];
    const stamped = (messageId: string) => ({ messageId, acceptedAtStopGeneration: 1 });
    expect(
      decideQueuedDelivery({ payload: stamped(MESSAGE_ID), session: session("queued", 1), attempts: 0, messages }),
    ).toEqual({
      kind: "skip",
      reason: "skipping stale queued agent session delivery",
      fields: { message_id: MESSAGE_ID, latest_user_message_id: "message-2" },
    });
    expect(
      decideQueuedDelivery({ payload: stamped("message-2"), session: session("queued", 1), attempts: 0, messages }),
    ).toEqual({ kind: "run" });
  });

  test("loads the transcript only for an interrupted session or an initial queued receipt", () => {
    expect(queuedDeliveryNeedsTranscript({ messageId: MESSAGE_ID }, session("interrupted"))).toBe(true);
    expect(queuedDeliveryNeedsTranscript({ messageId: MESSAGE_ID }, session("queued"))).toBe(true);
    expect(queuedDeliveryNeedsTranscript({ messageId: MESSAGE_ID, queuedUserMessage: "x" }, session("queued"))).toBe(
      false,
    );
    expect(queuedDeliveryNeedsTranscript({ messageId: MESSAGE_ID }, session("running"))).toBe(false);
  });
});

describe("earlierQueuedDelivery", () => {
  const queuedSession = (claim: string | null, status: "queued" | "idle" | "running" = "queued") => ({
    status,
    provider_options: claim ? { studio_turn_claim_message_id: claim } : {},
  });
  const later = { messageId: "later-post", sessionId: "session-1" };
  function queueHolding(...ids: string[]) {
    const lookups: string[] = [];
    return {
      lookups,
      queuedJob: async (jobId: string) => {
        lookups.push(jobId);
        return ids.includes(jobId) ? { run_id: "session-1" } : null;
      },
    };
  }

  test("a later delivery waits while the turn the session's claim names is still in the queue", async () => {
    // Production 2026-11-05: the earlier post's turn claimed the chat, then a project-VM drain sent
    // it back to the queue with a delay. The later post must not take the chat in between.
    const queue = queueHolding("earlier-post");
    await expect(
      earlierQueuedDelivery({
        payload: later,
        session: queuedSession("earlier-post"),
        loadMessages: async () => [userMessage("earlier-post")],
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBe("earlier-post");
  });

  test("a later delivery waits behind a deferred question answer, whose resume keeps the asking turn's claim", async () => {
    const queue = queueHolding("answer-1");
    await expect(
      earlierQueuedDelivery({
        payload: later,
        session: queuedSession("asking-turn"),
        loadMessages: async () => [userMessage("asking-turn"), userAnswer("answer-1", 2)],
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBe("answer-1");
    // The asking turn's own job was acknowledged when it asked; only the answer is still queued.
    expect(queue.lookups).toEqual(["asking-turn", "answer-1"]);
  });

  test("a delivery runs when nothing earlier is still queued for this chat", async () => {
    const queue = queueHolding("earlier-post");
    // Its own claim and its own row: a redelivery of the claiming turn, or an ordinary first message.
    await expect(
      earlierQueuedDelivery({
        payload: later,
        session: queuedSession("later-post"),
        loadMessages: async () => [userMessage("later-post")],
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBeNull();
    // The earlier turn already ran and its job was acknowledged.
    await expect(
      earlierQueuedDelivery({
        payload: later,
        session: queuedSession("acknowledged-post"),
        loadMessages: async () => [userMessage("acknowledged-post")],
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBeNull();
    // A job of another chat that happens to share the id never holds this one.
    await expect(
      earlierQueuedDelivery({
        payload: { ...later, sessionId: "session-2" },
        session: queuedSession("earlier-post"),
        loadMessages: async () => [],
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBeNull();
    expect(queue.lookups).toEqual(["acknowledged-post", "earlier-post"]);
  });

  test("the claim's own delivery never waits, so two deliveries cannot wait on each other", async () => {
    // A follow-up holding the claim asked a question; the answer was queued while it unwound, then
    // the follow-up's own job went back to the queue. It must run, not wait behind the answer that
    // in turn waits behind it.
    const queue = queueHolding("answer-1", "claiming-turn");
    let transcriptReads = 0;
    await expect(
      earlierQueuedDelivery({
        payload: { messageId: "claiming-turn", sessionId: "session-1" },
        session: queuedSession("claiming-turn"),
        loadMessages: async () => {
          transcriptReads += 1;
          return [userMessage("claiming-turn"), userAnswer("answer-1", 2)];
        },
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBeNull();
    // The answer waits behind the claim's delivery, which is still queued.
    await expect(
      earlierQueuedDelivery({
        payload: { messageId: "answer-1", sessionId: "session-1" },
        session: queuedSession("claiming-turn"),
        loadMessages: async () => {
          transcriptReads += 1;
          return [userMessage("claiming-turn"), userAnswer("answer-1", 2)];
        },
        queuedJob: queue.queuedJob,
      }),
    ).resolves.toBe("claiming-turn");
    // Neither needed the transcript: the claim decided both.
    expect(transcriptReads).toBe(0);
  });

  test("only a queued session is read: no deferral leaves an earlier turn behind any other status", async () => {
    const queue = queueHolding("earlier-post");
    for (const status of ["idle", "running"] as const) {
      await expect(
        earlierQueuedDelivery({
          payload: later,
          session: queuedSession("earlier-post", status),
          loadMessages: async () => [userMessage("earlier-post")],
          queuedJob: queue.queuedJob,
        }),
      ).resolves.toBeNull();
    }
    expect(queue.lookups).toEqual([]);
  });
});
