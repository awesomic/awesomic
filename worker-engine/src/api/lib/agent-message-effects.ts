import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { TaskMentionNotify } from "@/push/task-mention-notifier.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

const agentMessageLog = createLogger("agent-message");

export type AgentMessageTitleHook = (input: { taskId: string; sessionId: string }) => void;

/** Broadcast already-enqueued envelopes without turning live-delivery failure into queue compensation. */
export function publishAcceptedAgentMessageEnvelopes(
  bus: ChatEventBus,
  envelopes: readonly AgentEventEnvelope[],
): void {
  for (const envelope of envelopes) {
    try {
      bus.publish(envelope);
    } catch (error) {
      agentMessageLog.warn("agent accepted-message live publish failed after enqueue", {
        session_id: envelope.session_id,
        message_id: envelope.id,
        event_type: envelope.message_type,
        error_name: error instanceof Error ? error.name : "NonError",
      });
    }
  }
}

/** Run the non-essential title hook only after enqueue, without changing the accepted response. */
export function notifyUserMessageTitleHook(
  hook: AgentMessageTitleHook | undefined,
  input: { taskId: string; sessionId: string },
): void {
  if (!hook) return;
  try {
    hook(input);
  } catch (error) {
    // Title generation is non-essential after a durable enqueue. Log identifiers
    // and error class only; hook errors may carry prompt content.
    agentMessageLog.warn("agent title hook failed after enqueue", {
      task_id: input.taskId,
      session_id: input.sessionId,
      error_name: error instanceof Error ? error.name : "NonError",
    });
  }
}

export type AgentMessageMentionHook = TaskMentionNotify;

/**
 * Hand a newly accepted human message to the mention notifier: tagged teammates
 * follow the chat and get a push. Fire-and-forget after the message is durable,
 * so a mention failure never fails or slows the send. Callers skip replays and
 * retries, which re-send text whose mentions were already handled.
 */
export function notifyUserMessageMentions(
  hook: AgentMessageMentionHook | undefined,
  input: {
    taskId: string;
    messageId: string;
    authorUserId: string;
    text: string;
    alreadyNotifiedUserIds?: readonly string[];
  },
): void {
  // An anonymous (auth-optional) caller has no identity to mention from.
  if (!hook || !input.authorUserId) return;
  try {
    void hook(input);
  } catch (error) {
    agentMessageLog.warn("agent mention hook failed after accept", {
      task_id: input.taskId,
      message_id: input.messageId,
      error_name: error instanceof Error ? error.name : "NonError",
    });
  }
}
