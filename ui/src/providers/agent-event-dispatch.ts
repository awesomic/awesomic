/**
 * v2 chat envelope dispatcher.
 *
 * Mirrors the role `run-event-dispatch.ts` plays for v1 runs, but without
 * the legacy phase/step semantics. Every envelope from the SSE stream
 * (after seq-watermark dedup) lands here and gets fanned out to:
 *
 *   1. The supplied callbacks (`onMessage`, `onFileWrite`, etc.) — these
 *      drive the chat UI + iframe live-refresh.
 *   2. An internal "latest lifecycle status" cache so the Provider can
 *      surface the session's high-level state (idle/running/...) without
 *      re-reading every event.
 *
 * Keeping all envelope→store fan-out in one module (not parallel
 * subscribers in components) prevents the AGENTS.md § Conditional gotchas race where
 * two consumers process the same SSE event and disagree on order.
 */

import {
  AGENT_ACTIVITY_EVENT,
  AGENT_MESSAGE_DELTA_EVENT,
  type AgentActivityEvent,
  type AgentEventEnvelope,
  type AgentEventPayload,
  type AgentMessageDeltaEvent,
  type AgentSessionStatus,
} from "../api/agent-session";
import type { InstantReadDeliveryOrigin } from "../lib/instant-read-boot";

export interface AgentEventDispatchMetadata {
  origin: InstantReadDeliveryOrigin;
}

export interface AgentEventDispatchCallbacks {
  /** Assistant or user text. */
  onMessage?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "message" }>) => void;
  /** Transient assistant text that has no durable transcript sequence. */
  onMessageDelta?: (event: AgentMessageDeltaEvent) => void;
  /** Clear transient text when the stream crosses a reconnect/replay boundary. */
  onMessageDeltaReset?: (sessionId: string) => void;
  /** Live-only phase (thinking, a tool starting) that has no durable transcript sequence. */
  onActivity?: (event: AgentActivityEvent) => void;
  /** Extended-thinking block. */
  onThinking?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "thinking" }>) => void;
  /** Tool invocation (built-in or MCP). */
  onToolUse?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "tool_use" }>) => void;
  /** Tool response, linked to the parent tool_use via `parentId`. */
  onToolResult?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "tool_result" }>) => void;
  /** Blocking question asked by the agent. */
  onAgentQuestion?: (
    envelope: AgentEventEnvelope,
    payload: Extract<AgentEventPayload, { type: "agent_question" }>,
  ) => void;
  /** User answer to an agent question. */
  onAgentAnswer?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "agent_answer" }>) => void;
  /** File created / modified / deleted in cwd. Drives chat cards and artifact preview refreshes. */
  onFileWrite?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "file_write" }>) => void;
  /** Subagent forked / completed / errored. */
  onSubAgent?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "sub_agent" }>) => void;
  /** Session-level lifecycle transition. */
  onLifecycle?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "lifecycle" }>) => void;
  /** Persisted Instant Read observation for the first turn. */
  onBootNote?: (
    envelope: AgentEventEnvelope,
    payload: Extract<AgentEventPayload, { type: "boot_note" }>,
    metadata: AgentEventDispatchMetadata,
  ) => void;
  /** Recoverable / terminal error envelope. */
  onError?: (envelope: AgentEventEnvelope, payload: Extract<AgentEventPayload, { type: "error" }>) => void;
  /** Durable context boundary, shared by initial replay and live delivery. */
  onCompactBoundary?: (
    envelope: AgentEventEnvelope,
    payload: Extract<AgentEventPayload, { type: "compact_boundary" }>,
  ) => void;
}

export interface DispatchState {
  latestStatus: AgentSessionStatus | null;
  /** Highest seq ever dispatched — used as a lower bound when re-priming watermark. */
  highestSeq: number;
}

export function createDispatchState(): DispatchState {
  return { latestStatus: null, highestSeq: 0 };
}

/**
 * Dispatch one envelope. Idempotent at the call site — callers are
 * expected to gate by seq-watermark before calling. The dispatcher itself
 * does NOT dedupe; mixing dedup + dispatch in one helper makes the seq
 * source ambiguous (was it the consumer or me?).
 */
export function dispatchAgentEvent(
  state: DispatchState,
  event: AgentEventEnvelope | AgentMessageDeltaEvent | AgentActivityEvent,
  callbacks: AgentEventDispatchCallbacks,
  origin: InstantReadDeliveryOrigin = "live",
): void {
  if (!("content" in event)) {
    switch (event.type) {
      case AGENT_MESSAGE_DELTA_EVENT:
        callbacks.onMessageDelta?.(event);
        return;
      case AGENT_ACTIVITY_EVENT:
        callbacks.onActivity?.(event);
        return;
    }
  }

  const envelope = event;
  if (envelope.seq > state.highestSeq) state.highestSeq = envelope.seq;

  const payload = envelope.content;
  switch (payload.type) {
    case "message":
      callbacks.onMessage?.(envelope, payload);
      break;
    case "thinking":
      callbacks.onThinking?.(envelope, payload);
      break;
    case "tool_use":
      callbacks.onToolUse?.(envelope, payload);
      break;
    case "tool_result":
      callbacks.onToolResult?.(envelope, payload);
      break;
    case "agent_question":
      callbacks.onAgentQuestion?.(envelope, payload);
      break;
    case "agent_answer":
      callbacks.onAgentAnswer?.(envelope, payload);
      break;
    case "file_write":
      callbacks.onFileWrite?.(envelope, payload);
      break;
    case "sub_agent":
      callbacks.onSubAgent?.(envelope, payload);
      break;
    case "lifecycle":
      state.latestStatus = payload.status;
      callbacks.onLifecycle?.(envelope, payload);
      break;
    case "error":
      callbacks.onError?.(envelope, payload);
      break;
    case "compact_boundary":
      callbacks.onCompactBoundary?.(envelope, payload);
      break;
    case "model_fallback":
    case "tool_summary":
      // No side-effect callback — both render inline in the transcript.
      break;
    case "boot_note":
      callbacks.onBootNote?.(envelope, payload, { origin });
      break;
    default: {
      // Exhaustive — but if backend ships a new variant, the schema
      // validator already threw before we got here. Defensive `_never`
      // ensures the compiler complains when a new variant lands.
      const _never: never = payload;
      void _never;
    }
  }
}
