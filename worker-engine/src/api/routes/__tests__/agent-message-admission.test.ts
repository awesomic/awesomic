import { describe, expect, mock, test } from "bun:test";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  AGENT_PROVIDER_SWITCH_IN_FLIGHT_CODE,
  resolveAcceptedAgentMessageReplay,
  resolveActiveAgentMessageAdmission,
} from "../agent-message-admission.ts";

function session(provider: AgentSession["provider"]): AgentSession {
  return {
    id: "session-1",
    task_id: "task-1",
    provider,
    provider_session_id: null,
    provider_options: {},
    cwd_path: "/tmp/task-1",
    status: "running",
    created_at: new Date(0),
    updated_at: new Date(0),
    last_message_at: null,
    failure_count: 0,
    turn_count: 1,
    codex_usage_cumulative: null,
  };
}

function storeWithMessages(messages: AgentEventEnvelope[]): AgentSessionStore {
  return { loadMessages: mock(async () => messages) } as unknown as AgentSessionStore;
}

describe("agent message admission", () => {
  test("returns the first durable replay without consulting the queue", async () => {
    const replay = { sessionId: "session-1", messageId: "message-1", queued: false };
    const findAcceptedAgentTurn = mock(async () => null);

    await expect(
      resolveAcceptedAgentMessageReplay({
        taskId: "task-1",
        messageId: "message-1",
        findPersistedReplay: mock(async () => replay),
        queue: { findAcceptedAgentTurn },
      }),
    ).resolves.toEqual(replay);
    expect(findAcceptedAgentTurn).not.toHaveBeenCalled();
  });

  test("rechecks persistence after the queue handoff", async () => {
    const replay = { sessionId: "session-1", messageId: "message-1", queued: true as const };
    const findPersistedReplay = mock(async () => (findPersistedReplay.mock.calls.length === 1 ? null : replay));

    await expect(
      resolveAcceptedAgentMessageReplay({
        taskId: "task-1",
        messageId: "message-1",
        findPersistedReplay,
        queue: { findAcceptedAgentTurn: mock(async () => null) },
      }),
    ).resolves.toEqual(replay);
    expect(findPersistedReplay).toHaveBeenCalledTimes(2);
  });

  test("returns an already persisted running follow-up before route comparison", async () => {
    const message = {
      id: "message-1",
      session_id: "session-1",
      seq: 2,
      content: { type: "message", role: "user", text: "continue" },
    } as AgentEventEnvelope;

    await expect(
      resolveActiveAgentMessageAdmission({
        store: storeWithMessages([message]),
        session: session("claude"),
        effectiveProvider: "cursor",
        stableMessageId: "message-1",
      }),
    ).resolves.toMatchObject({ replay: { sessionId: "session-1", messageId: "message-1", queued: true } });
  });

  test("rejects a new follow-up whose effective provider differs from the active session", async () => {
    await expect(
      resolveActiveAgentMessageAdmission({
        store: storeWithMessages([]),
        session: session("claude"),
        effectiveProvider: "cursor",
        stableMessageId: "message-1",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: AGENT_PROVIDER_SWITCH_IN_FLIGHT_CODE });
  });
});
