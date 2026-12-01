/**
 * The runaway guard's terminal stop row, extracted from `agent-worker.ts`.
 *
 * Exercised here directly — no worker, no queue, no database — because the
 * module takes its message loader and logger as parameters. The pure reduction
 * rules live in `consecutive-failure-evidence.test.ts`; these pin what the
 * guard asks for, what it does when the transcript cannot be read, and the two
 * rows it ends the session on.
 */

import { describe, expect, mock, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "@/shared/types/events.ts";
import { buildRunawayCapEnvelopes, decideRunawayCap } from "../runaway-guard-evidence.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000901";

function envelope(
  seq: number,
  messageType: AgentEventEnvelope["message_type"],
  content: AgentEventPayload,
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    session_id: SESSION_ID,
    seq,
    role: "system",
    message_type: messageType,
    content,
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function failedAttempt(seq: number, causeCode: string): AgentEventEnvelope[] {
  return [
    envelope(seq, "lifecycle", { type: "lifecycle", status: "queued" }),
    envelope(seq + 1, "error", {
      type: "error",
      message: "This generation failed and its retries were exhausted.",
      recoverable: true,
      cause_code: causeCode as never,
    }),
    envelope(seq + 2, "lifecycle", { type: "lifecycle", status: "error", failure_streak: "continued" }),
  ];
}

function silentLog() {
  return { warn: mock(() => {}) };
}

describe("decideRunawayCap", () => {
  test("the turn ceiling names its own closed cause and never reads the transcript", async () => {
    const loadMessages = mock(async () => [] as AgentEventEnvelope[]);

    const cap = await decideRunawayCap({
      sessionId: SESSION_ID,
      failureCapped: false,
      failureCount: 0,
      maxSessionTurns: 40,
      loadMessages,
      log: silentLog(),
    });

    expect(cap).toEqual({
      reason: "stopped after reaching the 40-turn limit",
      causeCode: "turn_limit_reached",
      abortedAttemptCauses: [],
    });
    expect(loadMessages).toHaveBeenCalledTimes(0);
  });

  test("the failure cap reports the cause its aborted attempts recorded", async () => {
    const messages = [
      ...failedAttempt(1, "provider_replay_refused"),
      ...failedAttempt(4, "provider_replay_refused"),
      ...failedAttempt(7, "provider_replay_refused"),
      // The capped turn's own admission, already persisted when the guard trips.
      envelope(10, "lifecycle", { type: "lifecycle", status: "queued" }),
    ];
    const loadMessages = mock(async () => messages);

    const cap = await decideRunawayCap({
      sessionId: SESSION_ID,
      failureCapped: true,
      failureCount: 3,
      maxSessionTurns: 40,
      loadMessages,
      log: silentLog(),
    });

    expect(cap).toEqual({
      reason: "stopped after 3 consecutive failed attempts",
      causeCode: "provider_replay_refused",
      abortedAttemptCauses: ["provider_replay_refused"],
    });
    expect(loadMessages).toHaveBeenCalledTimes(1);
  });

  test("attempts that disagree still name every cause seen, oldest first", async () => {
    const loadMessages = async () => [
      ...failedAttempt(1, "workspace_restore_failed"),
      ...failedAttempt(4, "sandbox_stream_closed"),
    ];

    const cap = await decideRunawayCap({
      sessionId: SESSION_ID,
      failureCapped: true,
      failureCount: 2,
      maxSessionTurns: 40,
      loadMessages,
      log: silentLog(),
    });

    expect(cap.causeCode).toBe("sandbox_stream_closed");
    expect(cap.abortedAttemptCauses).toEqual(["workspace_restore_failed", "sandbox_stream_closed"]);
  });

  test("a transcript that cannot be read degrades to no evidence instead of throwing", async () => {
    // The guard exists to stop an expensive re-run loop. Attribution must never
    // be the reason a runaway session keeps running, so a read failure has to
    // resolve — the caller archives the session either way.
    const log = silentLog();

    const cap = await decideRunawayCap({
      sessionId: SESSION_ID,
      failureCapped: true,
      failureCount: 3,
      maxSessionTurns: 40,
      loadMessages: async () => {
        throw new Error("transcript unavailable");
      },
      log,
    });

    expect(cap).toEqual({
      reason: "stopped after 3 consecutive failed attempts",
      abortedAttemptCauses: [],
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe("buildRunawayCapEnvelopes", () => {
  test("ends the session on an error row then its terminal lifecycle, in seq order", () => {
    const [error, lifecycle] = buildRunawayCapEnvelopes({
      sessionId: SESSION_ID,
      startSeq: 11,
      cap: { reason: "stopped after 3 consecutive failed attempts", causeCode: "provider_replay_refused" },
    });

    expect(error.message_type).toBe("error");
    expect(error.seq).toBe(12);
    expect(error.content).toEqual({
      type: "error",
      message:
        "This generation was stopped automatically — stopped after 3 consecutive failed attempts. Send a new message to try again.",
      recoverable: true,
      cause_code: "provider_replay_refused",
    });
    // The cause rides the structured field only; no enum identifier is rendered
    // into copy a designer reads.
    expect((error.content as { message: string }).message).not.toContain("provider_replay_refused");
    expect(lifecycle.message_type).toBe("lifecycle");
    expect(lifecycle.seq).toBe(13);
    expect(lifecycle.content).toEqual({ type: "lifecycle", status: "error" });
    expect(lifecycle.id).not.toBe(error.id);
  });

  test("an unattributed streak persists no cause_code rather than inventing one", () => {
    const [error] = buildRunawayCapEnvelopes({
      sessionId: SESSION_ID,
      startSeq: 0,
      cap: { reason: "stopped after 3 consecutive failed attempts" },
    });

    expect("cause_code" in error.content).toBe(false);
  });
});
