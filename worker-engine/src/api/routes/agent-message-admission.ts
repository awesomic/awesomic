import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AcceptedAgentMessageReplay } from "@/api/lib/agent-message-retry.ts";
import { WorkerError } from "@/shared/index.ts";
import type { AgentEventEnvelope, AgentProviderId } from "@/shared/types/events.ts";

export const AGENT_PROVIDER_SWITCH_IN_FLIGHT_CODE = "AGENT_PROVIDER_SWITCH_IN_FLIGHT";
export const AGENT_PROVIDER_SWITCH_IN_FLIGHT_MESSAGE =
  "Wait for the active turn to finish before switching provider or routing mode.";

interface AcceptedAgentTurnLookup {
  findAcceptedAgentTurn(input: { taskId: string; messageId: string }): Promise<AcceptedAgentMessageReplay | null>;
}

export async function resolveAcceptedAgentMessageReplay(input: {
  taskId: string;
  messageId: string;
  findPersistedReplay: () => Promise<AcceptedAgentMessageReplay | null>;
  queue?: AcceptedAgentTurnLookup;
}): Promise<AcceptedAgentMessageReplay | null> {
  const persistedReplay = await input.findPersistedReplay();
  if (persistedReplay) return persistedReplay;
  if (!input.queue) throw new Error("agent message queue replay lookup is unavailable");

  const queuedReplay = await input.queue.findAcceptedAgentTurn({
    taskId: input.taskId,
    messageId: input.messageId,
  });
  if (queuedReplay) return queuedReplay;

  // The worker durably appends the queued message before ACK removes its
  // queue receipt. Re-check persistence to close that handoff race.
  return input.findPersistedReplay();
}

export interface ActiveAgentMessageAdmission {
  existingMessages: AgentEventEnvelope[] | null;
  replay: AcceptedAgentMessageReplay | null;
}

export async function resolveActiveAgentMessageAdmission(input: {
  store: AgentSessionStore;
  session: AgentSession;
  effectiveProvider: AgentProviderId;
  stableMessageId: string | null;
}): Promise<ActiveAgentMessageAdmission> {
  const existingMessages = input.stableMessageId ? await input.store.loadMessages(input.session.id) : null;
  if (input.stableMessageId) {
    const replayMessage = existingMessages?.find((message) => message.id === input.stableMessageId);
    if (replayMessage?.content.type === "message" && replayMessage.content.role === "user") {
      return {
        existingMessages,
        replay: {
          sessionId: input.session.id,
          messageId: input.stableMessageId,
          queued: replayMessage.seq > 1,
        },
      };
    }
  }
  if (input.session.provider !== input.effectiveProvider) {
    throw new WorkerError(AGENT_PROVIDER_SWITCH_IN_FLIGHT_MESSAGE, AGENT_PROVIDER_SWITCH_IN_FLIGHT_CODE, 409);
  }
  return { existingMessages, replay: null };
}
