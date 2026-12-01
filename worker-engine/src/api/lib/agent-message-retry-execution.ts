import type { PoolClient } from "pg";
import type { ArtifactContext } from "@/agent/artifact-context.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentMessageExecutionContext } from "@/agent/message-execution-context.ts";
import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { claimAgentSessionForRetryOnClient, compensateAgentSessionRetryOnClient } from "@/agent/session-retry.ts";
import { appendQueuedLifecycle, appendUserMessage, DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { VideoSelectionContext } from "@/agent/video-selection-context.ts";
import type { PgPool } from "@/db/pool.ts";
import { IdempotencyConflictError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { BriefMessageWire } from "@/shared/types/brief-plan.ts";
import type { AgentProviderId, MessageAuthorPayload, PromptSkillPayload } from "@/shared/types/events.ts";

const compactLog = createLogger("context-compaction");
const retryExecutionLog = createLogger("agent-message-retry-execution");

interface RetryTurnQueueInput {
  sessionId: string;
  taskId: string;
  messageId: string;
  actorUserId: string;
  model?: string;
  imageModel?: string;
  videoModel?: string;
  reasoningEffort?: AgentReasoningEffort;
  authSourceOverride?: "studio";
}

export interface ExecuteAgentMessageRetryInput {
  client: PoolClient;
  bus: ChatEventBus;
  taskId: string;
  sourceSessionId: string;
  provider: AgentProviderId;
  cwdPath: string;
  artifactsRoot?: string;
  messageId: string;
  /** User who sent the retry; billing actor for the queued turn. */
  actorUserId: string;
  content: string;
  author: MessageAuthorPayload;
  skills: PromptSkillPayload[];
  attachments: PromptAttachment[];
  /** Re-resolve attachment paths after the project-locked retry claim. */
  resolveAttachmentsAfterClaim?: () => Promise<PromptAttachment[]>;
  executionContext: AgentMessageExecutionContext;
  videoContext?: VideoSelectionContext;
  artifactContext?: ArtifactContext;
  /** The planned brief the source message carried, so the retried row keeps "Your brief". */
  brief?: BriefMessageWire;
  model?: string;
  imageModel?: string;
  videoModel?: string;
  reasoningEffort?: AgentReasoningEffort;
  authSourceOverride?: "studio";
  bindPromptSkills(messageId: string): Promise<void>;
  enqueueAgentTurn(input: RetryTurnQueueInput): Promise<void>;
  notifyTitleHook(input: { taskId: string; sessionId: string }): void;
}

export interface AgentMessageRetryExecutionResult {
  sessionId: string;
  messageId: string;
  freshAttempt: boolean;
}

/**
 * Execute the durable explicit-retry topology while the caller owns the retry
 * advisory lock. The route resolves and validates every boundary input first;
 * this service owns the mutation order and its exact compensation path.
 */
export async function executeAgentMessageRetry(
  input: ExecuteAgentMessageRetryInput,
): Promise<AgentMessageRetryExecutionResult> {
  const retryPool = input.client as unknown as PgPool;
  const retryStore = createAgentSessionStore(retryPool);
  const resolvedModel = input.model ?? DEFAULT_MODEL_BY_PROVIDER[input.provider];
  const retryClaim = await claimAgentSessionForRetryOnClient(input.client, {
    taskId: input.taskId,
    sourceSessionId: input.sourceSessionId,
    provider: input.provider,
    cwdPath: input.cwdPath,
    artifactsRoot: input.artifactsRoot,
    requestedModel: resolvedModel,
    turnId: input.messageId,
  });
  if (retryClaim.alreadyRunning) {
    throw new IdempotencyConflictError(`agent_retry_busy:${input.taskId}`, retryClaim.session.id);
  }

  const retrySession = retryClaim.session;
  let persistedRetrySeq: number | null = null;
  let envelope: Awaited<ReturnType<typeof appendUserMessage>>;
  let queuedLifecycle: Awaited<ReturnType<typeof appendQueuedLifecycle>>;
  try {
    const attachments = input.resolveAttachmentsAfterClaim
      ? await input.resolveAttachmentsAfterClaim()
      : input.attachments;
    envelope = await appendUserMessage({
      store: retryStore,
      sessionId: retrySession.id,
      content: input.content,
      author: input.author,
      skills: input.skills,
      attachments,
      executionContext: { ...input.executionContext, model: resolvedModel },
      videoContext: input.videoContext,
      artifactContext: input.artifactContext,
      brief: input.brief,
      messageId: input.messageId,
    });
    persistedRetrySeq = envelope.seq;
    await input.bindPromptSkills(envelope.id);
    queuedLifecycle = await appendQueuedLifecycle({
      store: retryStore,
      sessionId: retrySession.id,
      afterSeq: envelope.seq,
    });
    await input.enqueueAgentTurn({
      sessionId: retrySession.id,
      taskId: input.taskId,
      messageId: envelope.id,
      actorUserId: input.actorUserId,
      model: resolvedModel,
      imageModel: input.imageModel,
      videoModel: input.videoModel,
      reasoningEffort: input.reasoningEffort,
      authSourceOverride: input.authSourceOverride,
    });
  } catch (error) {
    if (persistedRetrySeq === null) {
      const persisted = await input.client
        .query<{ seq: number }>(`SELECT seq FROM agent_messages WHERE session_id = $1 AND id = $2`, [
          retrySession.id,
          input.messageId,
        ])
        .catch(() => ({ rows: [] }));
      persistedRetrySeq = persisted.rows[0]?.seq ?? null;
    }
    if (!retryClaim.compensation) {
      throw new WorkerError("retry claim compensation metadata missing", "AGENT_RETRY_COMPENSATION_MISSING", 500);
    }
    await compensateAgentSessionRetryOnClient(input.client, retryClaim.compensation, persistedRetrySeq);
    throw error;
  }

  for (const liveEnvelope of [envelope, queuedLifecycle]) {
    try {
      input.bus.publish(liveEnvelope);
    } catch (error) {
      retryExecutionLog.warn("agent retry live publish failed after enqueue", {
        session_id: retrySession.id,
        message_id: liveEnvelope.id,
        event_type: liveEnvelope.message_type,
        error_name: error instanceof Error ? error.name : "NonError",
      });
    }
  }
  if (retryClaim.expiredCompactionEvent) {
    try {
      input.bus.publish(retryClaim.expiredCompactionEvent);
    } catch {
      compactLog.warn("context-compaction expiry publish failed", {
        session_id: retryClaim.expiredCompactionEvent.session_id,
        reason: "provider_changed",
      });
    }
  }
  try {
    input.notifyTitleHook({ taskId: input.taskId, sessionId: retrySession.id });
  } catch (error) {
    retryExecutionLog.warn("agent retry title hook failed after enqueue", {
      task_id: input.taskId,
      session_id: retrySession.id,
      error_name: error instanceof Error ? error.name : "NonError",
    });
  }
  return {
    sessionId: retrySession.id,
    messageId: envelope.id,
    freshAttempt: input.sourceSessionId !== retrySession.id,
  };
}
