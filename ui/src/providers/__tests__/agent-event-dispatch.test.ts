/**
 * agent-event-dispatch.ts — pure switch on envelope.content.type, no React.
 *
 * Locks:
 *   - every envelope type routes to the matching callback
 *   - lifecycle envelopes update `state.latestStatus`
 *   - `state.highestSeq` tracks the max seq dispatched (for re-priming watermark)
 *   - callbacks are optional — missing callback is a silent no-op (not a throw)
 */

import { describe, expect, it, mock } from "bun:test";
import {
  AGENT_ACTIVITY_EVENT,
  AGENT_MESSAGE_DELTA_EVENT,
  type AgentActivityEvent,
  type AgentEventEnvelope,
  type AgentMessageDeltaEvent,
} from "../../api/agent-session";
import { type AgentEventDispatchCallbacks, createDispatchState, dispatchAgentEvent } from "../agent-event-dispatch";

function env<TPayload extends AgentEventEnvelope["content"]>(
  type: TPayload["type"],
  content: TPayload,
  seq = 1,
): AgentEventEnvelope {
  return {
    id: `e-${seq}`,
    sessionId: "S",
    seq,
    role: type === "message" ? "assistant" : type === "tool_result" ? "tool" : "system",
    messageType: type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date().toISOString(),
  };
}

function spyCallbacks(): {
  callbacks: AgentEventDispatchCallbacks;
  calls: Record<keyof AgentEventDispatchCallbacks, number>;
} {
  const calls = {
    onMessage: 0,
    onMessageDelta: 0,
    onMessageDeltaReset: 0,
    onActivity: 0,
    onThinking: 0,
    onToolUse: 0,
    onToolResult: 0,
    onAgentQuestion: 0,
    onAgentAnswer: 0,
    onFileWrite: 0,
    onSubAgent: 0,
    onLifecycle: 0,
    onBootNote: 0,
    onError: 0,
    onCompactBoundary: 0,
  };
  const callbacks: AgentEventDispatchCallbacks = {
    onMessage: mock(() => {
      calls.onMessage++;
    }) as AgentEventDispatchCallbacks["onMessage"],
    onMessageDelta: mock(() => {
      calls.onMessageDelta++;
    }) as AgentEventDispatchCallbacks["onMessageDelta"],
    onMessageDeltaReset: mock(() => {
      calls.onMessageDeltaReset++;
    }) as AgentEventDispatchCallbacks["onMessageDeltaReset"],
    onActivity: mock(() => {
      calls.onActivity++;
    }) as AgentEventDispatchCallbacks["onActivity"],
    onThinking: mock(() => {
      calls.onThinking++;
    }) as AgentEventDispatchCallbacks["onThinking"],
    onToolUse: mock(() => {
      calls.onToolUse++;
    }) as AgentEventDispatchCallbacks["onToolUse"],
    onToolResult: mock(() => {
      calls.onToolResult++;
    }) as AgentEventDispatchCallbacks["onToolResult"],
    onAgentQuestion: mock(() => {
      calls.onAgentQuestion++;
    }) as AgentEventDispatchCallbacks["onAgentQuestion"],
    onAgentAnswer: mock(() => {
      calls.onAgentAnswer++;
    }) as AgentEventDispatchCallbacks["onAgentAnswer"],
    onFileWrite: mock(() => {
      calls.onFileWrite++;
    }) as AgentEventDispatchCallbacks["onFileWrite"],
    onSubAgent: mock(() => {
      calls.onSubAgent++;
    }) as AgentEventDispatchCallbacks["onSubAgent"],
    onLifecycle: mock(() => {
      calls.onLifecycle++;
    }) as AgentEventDispatchCallbacks["onLifecycle"],
    onBootNote: mock(() => {
      calls.onBootNote++;
    }) as AgentEventDispatchCallbacks["onBootNote"],
    onError: mock(() => {
      calls.onError++;
    }) as AgentEventDispatchCallbacks["onError"],
    onCompactBoundary: mock(() => {
      calls.onCompactBoundary++;
    }) as AgentEventDispatchCallbacks["onCompactBoundary"],
  };
  return { callbacks, calls };
}

describe("dispatchAgentEvent", () => {
  it("routes every envelope type to the matching callback", () => {
    const state = createDispatchState();
    const { callbacks, calls } = spyCallbacks();

    dispatchAgentEvent(state, env("message", { type: "message", role: "assistant", text: "x" }, 1), callbacks);
    dispatchAgentEvent(state, env("thinking", { type: "thinking", text: "..." }, 2), callbacks);
    dispatchAgentEvent(
      state,
      env("tool_use", { type: "tool_use", toolName: "Read", toolUseId: "t", input: {} }, 3),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      env("tool_result", { type: "tool_result", toolUseId: "t", output: "ok", isError: false }, 4),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      env(
        "agent_question",
        {
          type: "agent_question",
          questionId: "q1",
          header: "Pick one",
          question: "Which direction?",
          options: [{ id: "a", label: "A", description: "A direction" }],
          multiSelect: false,
          allowFreeText: false,
          status: "pending",
        },
        5,
      ),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      env(
        "agent_answer",
        {
          type: "agent_answer",
          questionId: "q1",
          selectedOptionIds: ["a"],
          selectedOptions: [{ id: "a", label: "A", description: "A direction" }],
          text: "A",
        },
        6,
      ),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      env(
        "file_write",
        { type: "file_write", path: "index.html", size: 10, mimeType: "text/html", deletedAt: null },
        7,
      ),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      env("sub_agent", { type: "sub_agent", kind: "started", agentName: "r", subagentId: "s" }, 8),
      callbacks,
    );
    dispatchAgentEvent(state, env("lifecycle", { type: "lifecycle", status: "running" }, 9), callbacks);
    dispatchAgentEvent(
      state,
      env(
        "boot_note",
        { type: "boot_note", kind: "instant_read", text: "A launch page — got it.", turnId: "turn-1" },
        10,
      ),
      callbacks,
    );
    dispatchAgentEvent(state, env("error", { type: "error", message: "boom", recoverable: false }, 11), callbacks);
    dispatchAgentEvent(
      state,
      env(
        "compact_boundary",
        { type: "compact_boundary", summary: "recap", compactedThroughSeq: 6, trigger: "auto" },
        11,
      ),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        sessionId: "S",
        messageId: "provider-message-1",
        textDelta: "hello",
      } satisfies AgentMessageDeltaEvent,
      callbacks,
    );
    const highestSeqBeforeActivity = state.highestSeq;
    dispatchAgentEvent(
      state,
      {
        type: AGENT_ACTIVITY_EVENT,
        sessionId: "S",
        turnId: "T",
        phase: "tool",
        toolName: "Read",
      } satisfies AgentActivityEvent,
      callbacks,
    );
    // A live-only phase carries no sequence: it never moves the resume watermark.
    expect(state.highestSeq).toBe(highestSeqBeforeActivity);

    expect(calls).toEqual({
      onMessage: 1,
      onMessageDelta: 1,
      onMessageDeltaReset: 0,
      onActivity: 1,
      onThinking: 1,
      onToolUse: 1,
      onToolResult: 1,
      onAgentQuestion: 1,
      onAgentAnswer: 1,
      onFileWrite: 1,
      onSubAgent: 1,
      onLifecycle: 1,
      onBootNote: 1,
      onError: 1,
      onCompactBoundary: 1,
    });
  });

  it("tracks highestSeq across dispatches", () => {
    const state = createDispatchState();
    dispatchAgentEvent(state, env("message", { type: "message", role: "assistant", text: "a" }, 5), {});
    expect(state.highestSeq).toBe(5);
    // earlier seq does NOT regress the high-water mark (consumer ought to dedup before us)
    dispatchAgentEvent(state, env("message", { type: "message", role: "assistant", text: "b" }, 2), {});
    expect(state.highestSeq).toBe(5);
    dispatchAgentEvent(state, env("message", { type: "message", role: "assistant", text: "c" }, 9), {});
    expect(state.highestSeq).toBe(9);
  });

  it("lifecycle envelopes update state.latestStatus", () => {
    const state = createDispatchState();
    expect(state.latestStatus).toBeNull();
    dispatchAgentEvent(state, env("lifecycle", { type: "lifecycle", status: "running" }, 1), {});
    expect(state.latestStatus).toBe("running");
    dispatchAgentEvent(state, env("lifecycle", { type: "lifecycle", status: "idle" }, 2), {});
    expect(state.latestStatus).toBe("idle");
  });

  it("forwards boot-note delivery origin through the single dispatcher", () => {
    const origins: string[] = [];
    const note = env(
      "boot_note",
      { type: "boot_note", kind: "instant_read", text: "A launch page — got it.", turnId: "turn-1" },
      1,
    );

    dispatchAgentEvent(
      createDispatchState(),
      note,
      { onBootNote: (_envelope, _payload, metadata) => origins.push(metadata.origin) },
      "replay",
    );
    dispatchAgentEvent(
      createDispatchState(),
      { ...note, id: "e-2", seq: 2 },
      { onBootNote: (_envelope, _payload, metadata) => origins.push(metadata.origin) },
      "live",
    );

    expect(origins).toEqual(["replay", "live"]);
  });

  it("is a silent no-op when the matching callback is missing", () => {
    const state = createDispatchState();
    expect(() =>
      dispatchAgentEvent(state, env("message", { type: "message", role: "assistant", text: "x" }, 1), {}),
    ).not.toThrow();
  });

  it("routes typed deferred outcomes with their exact opaque request id", () => {
    const state = createDispatchState();
    const requestId = "2026-07-27T08:09:10.123456Z";
    const outcomes: Array<{ type: string; requestId?: string }> = [];
    const callbacks: AgentEventDispatchCallbacks = {
      onCompactBoundary: (_envelope, payload) => outcomes.push(payload),
      onError: (_envelope, payload) => outcomes.push(payload),
    };

    dispatchAgentEvent(
      state,
      env(
        "compact_boundary",
        {
          type: "compact_boundary",
          summary: "scheduled recap",
          compactedThroughSeq: 8,
          trigger: "deferred",
          requestId,
        },
        12,
      ),
      callbacks,
    );
    dispatchAgentEvent(
      state,
      env(
        "error",
        {
          type: "error",
          message: "display-only prose",
          recoverable: true,
          code: "context_compaction_expired",
          requestId,
          reason: "provider_changed",
          turnContinued: true,
        },
        13,
      ),
      callbacks,
    );

    expect(outcomes).toEqual([
      expect.objectContaining({ type: "compact_boundary", trigger: "deferred", requestId }),
      expect.objectContaining({
        type: "error",
        code: "context_compaction_expired",
        requestId,
        reason: "provider_changed",
        turnContinued: true,
      }),
    ]);
  });
});
