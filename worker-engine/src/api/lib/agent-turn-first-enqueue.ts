/**
 * Queues a claimed task's first turn whose user message is already saved: the queued
 * lifecycle row, the queue job (instant read, stop generation, model and media policy),
 * the live publish and the title refresh. The message route and Start task both end a
 * first turn here, so the first-turn contract changes in one place.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentExecutionProfile } from "@/agent/execution-profile.ts";
import { shouldTriggerInstantRead } from "@/agent/instant-read.ts";
import type { StudioMediaPolicy } from "@/agent/message-execution-context.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { type AgentSession, type AgentSessionStore, agentSessionStopGeneration } from "@/agent/session.ts";
import { taskHasEarlierConversation } from "@/agent/task-conversation-context.ts";
import { appendQueuedLifecycle } from "@/agent/turn-start.ts";
import {
  type AgentMessageTitleHook,
  notifyUserMessageTitleHook,
  publishAcceptedAgentMessageEnvelopes,
} from "@/api/lib/agent-message-effects.ts";
import type { AgentMessageQueue } from "@/api/lib/agent-turn-submit-inputs.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

export async function queueClaimedFirstTurn(
  deps: {
    pool: PgPool;
    store: AgentSessionStore;
    queue: AgentMessageQueue;
    bus: ChatEventBus;
    onUserMessage?: AgentMessageTitleHook;
  },
  input: {
    session: AgentSession;
    taskId: string;
    /** The saved user message this turn answers. */
    message: { id: string; seq: number };
    /**
     * The session's last row, which the queued lifecycle follows. The message route's fresh
     * message is that row; a held message saved earlier may have rows after it.
     */
    afterSeq: number;
    executionProfile: AgentExecutionProfile;
    actorUserId: string;
    model: string;
    imageModel?: string;
    videoModel?: string;
    reasoningEffort?: AgentReasoningEffort;
    authSourceOverride?: "studio";
    studioMediaPolicy?: StudioMediaPolicy;
    /** Envelopes published ahead of the queued row (the message route's fresh user message). */
    publishFirst?: readonly AgentEventEnvelope[];
  },
): Promise<void> {
  const { session, message } = input;
  const queuedLifecycle = await appendQueuedLifecycle({
    store: deps.store,
    sessionId: session.id,
    afterSeq: input.afterSeq,
  });
  await deps.queue.enqueueAgentTurn({
    sessionId: session.id,
    taskId: input.taskId,
    messageId: message.id,
    // A Pause pressed while this first message still waits cancels it, even
    // in the moment before the worker holds the turn; see queued-delivery-guard.ts.
    acceptedAtStopGeneration: agentSessionStopGeneration(session),
    actorUserId: input.actorUserId,
    instantReadCandidate: await shouldTriggerInstantRead({
      messageSeq: message.seq,
      sessionTurnCount: session.turn_count,
      executionProfile: input.executionProfile,
      hasEarlierTaskConversation: () =>
        taskHasEarlierConversation(deps.pool, { taskId: input.taskId, currentMessageId: message.id }),
    }),
    model: input.model,
    imageModel: input.imageModel,
    videoModel: input.videoModel,
    reasoningEffort: input.reasoningEffort,
    authSourceOverride: input.authSourceOverride,
    ...(input.studioMediaPolicy ? { studioMediaPolicy: input.studioMediaPolicy } : {}),
  });
  publishAcceptedAgentMessageEnvelopes(deps.bus, [...(input.publishFirst ?? []), queuedLifecycle]);
  // Fire-and-forget title regeneration from the conversation so far; never blocks the answer.
  notifyUserMessageTitleHook(deps.onUserMessage, { taskId: input.taskId, sessionId: session.id });
}
