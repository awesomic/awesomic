import { randomUUID } from "node:crypto";
import { assertSourcePurposeProfile } from "@/agent/execution-profile.ts";
import { AGENT_MESSAGE_PAYER_TEAM_FIELD } from "@/agent/message-execution-context.ts";
import { serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import {
  AgentSessionMustReuseMismatchError,
  agentSessionStopGeneration,
  claimAgentSessionForTurn,
  releaseAgentSessionTurnClaim,
} from "@/agent/session.ts";
import { billingHoldConflict, readTaskHoldReason } from "@/agent/task-billing-hold.ts";
import {
  appendAndPublishUserMessage,
  appendUserMessage,
  DEFAULT_MODEL_BY_PROVIDER,
  deriveAgentMessageId,
  deriveAgentRetryMessageId,
  publishQueuedLifecycle,
} from "@/agent/turn-start.ts";
import {
  preparePromptAttachments,
  releasePromptAttachmentReservations,
  resolvePromptAttachments,
} from "@/api/lib/agent-message-attachments.ts";
import { notifyUserMessageTitleHook } from "@/api/lib/agent-message-effects.ts";
import {
  acquireAgentMessageRetryLock,
  findAcceptedAgentMessageReplay,
  findAgentMessageRetryAttempt,
  loadAgentMessageRetrySource,
  resolveCursorOperationalRetryFallback,
  resolveRetryRequestedIdentity,
} from "@/api/lib/agent-message-retry.ts";
import { executeAgentMessageRetry } from "@/api/lib/agent-message-retry-execution.ts";
import { saveBillingHeldFirstTurn } from "@/api/lib/agent-turn-billing-hold.ts";
import { queueClaimedFirstTurn } from "@/api/lib/agent-turn-first-enqueue.ts";
import { plannerBriefSessionId, savePlannerBriefMessage } from "@/api/lib/agent-turn-planner-brief.ts";
import {
  type AgentMessageBody,
  type AgentMessageFullInput,
  assertHumanBriefingAdmission,
  claimStudioRetryAfterPersonalFailure,
  releaseHumanBriefingMessage,
  reserveHumanBriefingMessage,
  resolveAgentTurnInputs,
  rollbackStudioRetryClaim,
  type StudioRetryClaim,
  type SubmitAgentTurnDeps,
  type SubmitAgentTurnInput,
  type SubmitAgentTurnResult,
} from "@/api/lib/agent-turn-submit-inputs.ts";
import { requireTaskEditor } from "@/api/middleware/require-owner.ts";
import {
  resolveAcceptedAgentMessageReplay,
  resolveActiveAgentMessageAdmission,
} from "@/api/routes/agent-message-admission.ts";
import { queuedFollowUpFields } from "@/api/routes/agent-message-follow-up.ts";
import { bindPromptSkills } from "@/api/routes/agent-message-skills.ts";
import type { PgPool } from "@/db/pool.ts";
import { isCursorExecutionSuppressed } from "@/monitoring/cursor/health.ts";
import {
  ConflictError,
  ForbiddenError,
  IdempotencyConflictError,
  NotFoundError,
  ValidationError,
  WorkerError,
} from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export type {
  AgentMessageBody,
  AgentMessageFullInput,
  AgentMessageQueue,
  SubmitAgentTurnDeps,
  SubmitAgentTurnInput,
  SubmitAgentTurnResult,
} from "@/api/lib/agent-turn-submit-inputs.ts";

const compactLog = createLogger("context-compaction");

export type { AgentMessageTitleHook } from "@/api/lib/agent-message-effects.ts";

/**
 * The turn runs at the tier the route admitted. A route that admits none (the trial's
 * fixed-tier model, Kimi or Gemini, pins its own) leaves the turn with no tier at all,
 * so the tier the message was saved with does not survive the fit: it would reach the
 * queue and the run with a tier the model refuses.
 */
export function withAdmittedReasoningEffort(
  turnInput: AgentMessageBody,
  admittedReasoningEffort: AgentMessageBody["reasoningEffort"],
): AgentMessageBody {
  if (admittedReasoningEffort) return { ...turnInput, reasoningEffort: admittedReasoningEffort };
  if (turnInput.reasoningEffort === undefined) return turnInput;
  const { reasoningEffort: _droppedEffort, ...withoutEffort } = turnInput;
  return withoutEffort;
}

async function submitAgentTurnCoreImpl(
  deps: SubmitAgentTurnDeps,
  input: AgentMessageFullInput,
  briefSlot: { reservedFor: string | null },
): Promise<SubmitAgentTurnResult> {
  const { pool, store, queue, bus } = deps;
  const options = deps;
  const body = input;
  const ctx = input.ctx;
  const idempotencyKey = input.idempotencyKey;
  if (body.retryOfMessageId && !idempotencyKey) {
    throw new ValidationError("Idempotency-Key header is required for an explicit retry", {
      "Idempotency-Key": "missing or empty",
    });
  }
  if (body.authSourceOverride === "studio" && !idempotencyKey) {
    throw new ValidationError("Idempotency-Key header is required for a Studio retry", {
      "Idempotency-Key": "missing or empty",
    });
  }
  await requireTaskEditor(pool, body.taskId, ctx);
  if (options.executionProfile === "human_briefing") await assertHumanBriefingAdmission(pool, ctx, body);

  const stableMessageId = idempotencyKey
    ? body.retryOfMessageId
      ? deriveAgentRetryMessageId(body.taskId, idempotencyKey, body.retryOfMessageId)
      : deriveAgentMessageId(body.taskId, idempotencyKey)
    : null;
  if (stableMessageId && !body.retryOfMessageId) {
    const replay = await resolveAcceptedAgentMessageReplay({
      taskId: body.taskId,
      messageId: stableMessageId,
      findPersistedReplay: () =>
        findAcceptedAgentMessageReplay(pool, {
          taskId: body.taskId,
          messageId: stableMessageId,
        }),
      queue: queue.findAcceptedAgentTurn
        ? { findAcceptedAgentTurn: (input) => queue.findAcceptedAgentTurn?.(input) ?? Promise.resolve(null) }
        : undefined,
    });
    if (replay) {
      // The held first message, sent again: it is still waiting for a plan.
      if ((await readTaskHoldReason(pool, body.taskId)) !== null) {
        return { kind: "held", sessionId: replay.sessionId, messageId: replay.messageId, replay: true };
      }
      return {
        kind: "replay",
        sessionId: replay.sessionId,
        messageId: replay.messageId,
        queued: replay.queued,
        replay: true,
      };
    }
  }

  // Verify the task exists.
  const task = await pool.query<{
    id: string;
    team_id: string | null;
    project_id: string | null;
    agent_provider: AgentProviderId;
    source: "agent" | "human";
    created_by: string | null;
    assigned_to: string | null;
    hold_reason: string | null;
  }>(
    `SELECT id, team_id, project_id, agent_provider, source, created_by, assigned_to, hold_reason FROM tasks WHERE id = $1`,
    [body.taskId],
  );
  const taskRow = task.rows[0];
  if (!taskRow) throw new NotFoundError("Task", body.taskId);
  // A held task runs only through "Start task"; a new message or a retry would start it.
  if (taskRow.hold_reason !== null) throw billingHoldConflict();
  const executionProfile = options.executionProfile ?? "task_execution";
  assertSourcePurposeProfile({ source: taskRow.source, purpose: executionProfile, profile: executionProfile });
  // Planner mode (#5162): the client already confirmed the type and the description, so the brief's
  // message is saved with no brief agent turn and no route, quota or model admission.
  if (executionProfile === "human_briefing") {
    const plannerSessionId = await plannerBriefSessionId(pool, body.taskId);
    if (plannerSessionId) {
      // A retry would start the brief agent turn a Planner brief never runs.
      if (body.retryOfMessageId !== undefined) throw new ConflictError("A Planner brief message is never retried");
      return savePlannerBriefMessage(deps, {
        sessionId: plannerSessionId,
        projectId: taskRow.project_id,
        turnInput: body,
        actorUserId: ctx.userId,
        author: input.author,
        stableMessageId,
      });
    }
  }
  let turnInput: AgentMessageBody = body;
  let sourceSessionId: string | null = null;
  let cursorOperationalFallback = false;
  /** Set for a retry: the pair the original turn was asked for, not the pair it ran on. */
  let inheritedRequestedIdentity: { provider: AgentProviderId; model?: string } | null = null;
  await using retryLock =
    body.retryOfMessageId && stableMessageId ? await acquireAgentMessageRetryLock(pool, stableMessageId) : null;
  const operationPool = (retryLock?.client as unknown as PgPool | undefined) ?? pool;
  if (body.retryOfMessageId) {
    const retryQueryable = retryLock?.client ?? pool;
    const retrySource = await loadAgentMessageRetrySource(retryQueryable, {
      taskId: body.taskId,
      messageId: body.retryOfMessageId,
    });
    if (retrySource.content.trim().length === 0 && retrySource.attachments.length === 0) {
      throw new ValidationError("retry source content or attachments are required", {
        retry_of_message_id: "retry source has no content or attachments",
      });
    }
    sourceSessionId = retrySource.sessionId;
    const retryFallback = resolveCursorOperationalRetryFallback(
      retrySource,
      retrySource.provider === "cursor" ? await isCursorExecutionSuppressed(operationPool) : false,
    );
    cursorOperationalFallback = retryFallback !== null;
    inheritedRequestedIdentity = resolveRetryRequestedIdentity(retrySource);
    const retryModel = retryFallback?.model ?? retrySource.model;
    if (!stableMessageId) throw new ValidationError("Idempotency-Key header is required for an explicit retry");
    const existingAttempt = await findAgentMessageRetryAttempt(retryQueryable, {
      taskId: body.taskId,
      messageId: stableMessageId,
    });
    if (existingAttempt) {
      return {
        kind: "replay",
        sessionId: existingAttempt.sessionId,
        messageId: existingAttempt.messageId,
        queued: false,
        freshAttempt: retrySource.sessionId !== existingAttempt.sessionId,
        replay: true,
      };
    }
    turnInput = {
      taskId: body.taskId,
      content: retrySource.content,
      provider: retryFallback?.provider ?? retrySource.provider,
      ...(retryModel ? { model: retryModel } : {}),
      ...(retrySource.executionContext?.imageModel ? { imageModel: retrySource.executionContext.imageModel } : {}),
      ...(retrySource.executionContext?.videoModel ? { videoModel: retrySource.executionContext.videoModel } : {}),
      ...(retrySource.executionContext?.reasoningEffort
        ? { reasoningEffort: retrySource.executionContext.reasoningEffort }
        : {}),
      skillIds: retrySource.skillIds,
      skillPlacements: retrySource.skillPlacements,
      attachments: retrySource.attachments,
      ...(retrySource.videoContext ? { videoContext: retrySource.videoContext } : {}),
      ...(retrySource.artifactContext ? { artifactContext: retrySource.artifactContext } : {}),
      ...(retrySource.brief ? { brief: retrySource.brief } : {}),
      retryOfMessageId: body.retryOfMessageId,
    };
  }
  const {
    billingHold,
    studioMediaPolicy,
    promptSkills,
    promptApps,
    requestedProvider,
    provider,
    effectiveModel,
    executionRoute,
    decision,
    skillPayloads,
    validatedVideoContext,
    cwdPath,
    executionContext,
    reasoningEffort: admittedReasoningEffort,
  } = await resolveAgentTurnInputs({
    deps,
    operationPool,
    quotaClient: retryLock?.client,
    task: taskRow,
    body,
    turnInput,
    cursorOperationalFallback,
    inheritedRequestedIdentity,
    executionProfile,
  });
  // The admitted tier is the one that runs: a free trial that named none runs at Medium.
  turnInput = withAdmittedReasoningEffort(turnInput, admittedReasoningEffort);
  const author = input.author;
  if (billingHold) {
    return saveBillingHeldFirstTurn(deps, {
      task: taskRow,
      quota: billingHold,
      turnInput,
      actorUserId: ctx.userId,
      author,
      stableMessageId,
      purpose: executionProfile,
      requestedProvider,
      provider,
      effectiveModel,
      cwdPath,
      executionContext,
      skillPayloads,
      promptSkills,
      promptApps,
      videoContext: validatedVideoContext,
    });
  }
  // Every admission passed: this message takes one of the brief's funded messages.
  if (executionProfile === "human_briefing") {
    await reserveHumanBriefingMessage(pool, body.taskId);
    briefSlot.reservedFor = body.taskId;
  }
  let attachmentPayloads: PromptAttachment[] = [];

  if (body.retryOfMessageId && stableMessageId && sourceSessionId) {
    // Pending attachments need the real connection pool for the marked
    // projection transaction. The retry advisory lock remains held on
    // retryLock.client while this runs.
    attachmentPayloads = await resolvePromptAttachments(pool, {
      attachments: turnInput.attachments,
      projectId: taskRow.project_id,
      artifactsRoot: options.artifactsRoot,
      binding: { sessionId: sourceSessionId, messageId: body.retryOfMessageId },
    });
    const retryClient = retryLock?.client;
    if (!retryClient) {
      throw new WorkerError("retry lock missing", "AGENT_RETRY_LOCK_MISSING", 500);
    }
    const studioRetryClaim =
      body.authSourceOverride === "studio"
        ? await claimStudioRetryAfterPersonalFailure(operationPool, {
            sessionId: sourceSessionId,
            provider,
            sourceMessageId: body.retryOfMessageId,
            attemptMessageId: stableMessageId,
          })
        : null;
    try {
      const result = await executeAgentMessageRetry({
        client: retryClient,
        bus,
        taskId: body.taskId,
        sourceSessionId,
        provider,
        cwdPath,
        artifactsRoot: options.artifactsRoot,
        messageId: stableMessageId,
        actorUserId: ctx.userId,
        content: turnInput.content,
        author,
        skills: skillPayloads,
        attachments: attachmentPayloads,
        resolveAttachmentsAfterClaim: () =>
          resolvePromptAttachments(operationPool, {
            attachments: turnInput.attachments,
            projectId: taskRow.project_id,
          }),
        executionContext,
        videoContext: validatedVideoContext,
        artifactContext: turnInput.artifactContext,
        brief: turnInput.brief,
        model: effectiveModel,
        imageModel: turnInput.imageModel,
        videoModel: turnInput.videoModel,
        reasoningEffort: turnInput.reasoningEffort,
        authSourceOverride: body.authSourceOverride,
        bindPromptSkills: async (messageId) => {
          if (promptSkills.length === 0) return;
          if (!taskRow.team_id) throw new ValidationError("skills can only be used in team chats");
          await bindPromptSkills(retryClient as unknown as PgPool, {
            skills: promptSkills,
            teamId: taskRow.team_id,
            messageId,
            userId: ctx.userId,
          });
        },
        enqueueAgentTurn: (input) => queue.enqueueAgentTurn(input),
        notifyTitleHook: (input) => notifyUserMessageTitleHook(options.onUserMessage, input),
      });
      return {
        kind: "accepted",
        sessionId: result.sessionId,
        messageId: result.messageId,
        queued: false,
        freshAttempt: result.freshAttempt,
        replay: false,
      };
    } catch (error) {
      if (studioRetryClaim) {
        await rollbackStudioRetryClaim(pool, sourceSessionId, studioRetryClaim).catch((rollbackError) => {
          compactLog.warn("failed to rollback explicit Studio retry claim", {
            session_id: sourceSessionId,
            error_type: rollbackError instanceof Error ? rollbackError.name : "non_error_throw",
          });
        });
      }
      throw error;
    }
  }

  let studioRetryClaim: StudioRetryClaim | null = null;
  let studioRetrySessionId: string | null = null;
  let studioRetryPersisted = false;
  if (body.authSourceOverride === "studio") {
    const retrySession = await store.getByTask(body.taskId);
    if (!retrySession) {
      throw new ValidationError("Studio retry requires the latest failed personal turn.", {
        auth_source: "no eligible failed personal turn",
      });
    }
    studioRetrySessionId = retrySession.id;
    studioRetryClaim = await claimStudioRetryAfterPersonalFailure(pool, {
      sessionId: retrySession.id,
      provider,
      sourceMessageId: null,
      attemptMessageId: stableMessageId as string,
    });
    studioRetryPersisted = !studioRetryClaim.newlyClaimed;
  }

  let claim: Awaited<ReturnType<typeof claimAgentSessionForTurn>>;
  const turnId = stableMessageId ?? randomUUID();
  try {
    claim = await claimAgentSessionForTurn(pool, {
      taskId: body.taskId,
      provider,
      cwdPath,
      artifactsRoot: options.artifactsRoot,
      requestedModel: effectiveModel ?? null,
      mustReuseSessionId: studioRetrySessionId ?? undefined,
      turnId,
      purpose: executionProfile,
      trialAdmissionUserId: ctx.userId,
      requireFirstTurn: deps.requireFirstTurn === true,
    });
  } catch (error) {
    if (studioRetryClaim && studioRetrySessionId) {
      await rollbackStudioRetryClaim(pool, studioRetrySessionId, studioRetryClaim);
    }
    if (error instanceof AgentSessionMustReuseMismatchError) {
      throw new ValidationError("Studio retry requires the latest failed personal turn.", {
        auth_source: "no eligible failed personal turn",
      });
    }
    throw error;
  }
  let existingMessages = null;
  if (claim.alreadyRunning) {
    try {
      const admission = await resolveActiveAgentMessageAdmission({
        store,
        session: claim.session,
        effectiveProvider: provider,
        stableMessageId,
      });
      existingMessages = admission.existingMessages;
      if (admission.replay) {
        return {
          kind: "replay",
          sessionId: admission.replay.sessionId,
          messageId: admission.replay.messageId,
          queued: admission.replay.queued,
          replay: true,
        };
      }
    } catch (error) {
      if (studioRetryClaim && !studioRetryPersisted) {
        await rollbackStudioRetryClaim(pool, claim.session.id, studioRetryClaim);
      }
      throw error;
    }
  }
  // The project lock held by claimAgentSessionForTurn freezes rollout
  // authority before the session becomes queued. Reserve staged attachment
  // names under that authority, but leave canonical projection to worker
  // pickup after this exact user message is durable.
  const attachmentMessageId = turnId;
  try {
    attachmentPayloads = await preparePromptAttachments(operationPool, {
      attachments: turnInput.attachments,
      projectId: taskRow.project_id,
      artifactsRoot: options.artifactsRoot,
      actorUserId: ctx.userId,
      binding: { sessionId: claim.session.id, messageId: attachmentMessageId },
    });
  } catch (error) {
    if (studioRetryClaim && !studioRetryPersisted) {
      await rollbackStudioRetryClaim(pool, claim.session.id, studioRetryClaim);
    }
    if (claim.releaseToken) await releaseAgentSessionTurnClaim(pool, claim.releaseToken).catch(() => {});
    throw error;
  }
  const releaseUndurableAttachmentReservations = async () => {
    try {
      const durable = (await store.loadMessages(claim.session.id)).some(
        (message) =>
          message.id === attachmentMessageId && message.role === "user" && message.message_type === "message",
      );
      if (durable) return;
      await releasePromptAttachmentReservations(pool, {
        attachments: turnInput.attachments,
        projectId: taskRow.project_id,
        artifactsRoot: options.artifactsRoot,
        actorUserId: ctx.userId,
        binding: { sessionId: claim.session.id, messageId: attachmentMessageId },
      });
    } catch (error) {
      // An unknown persistence outcome must keep the reservation: releasing
      // it could let another turn claim bytes referenced by a durable message.
      compactLog.warn("failed to release undurable staged attachment reservation", {
        task_id: body.taskId,
        session_id: claim.session.id,
        message_id: attachmentMessageId,
        error_type: error instanceof Error ? error.name : "non_error_throw",
      });
    }
  };
  if (claim.expiredCompactionEvent) {
    try {
      bus.publish(claim.expiredCompactionEvent);
    } catch {
      // The expiry is already durable and replay will repair live delivery.
      compactLog.warn("context-compaction expiry publish failed", {
        session_id: claim.expiredCompactionEvent.session_id,
        reason: "provider_changed",
      });
    }
  }
  let modelForActiveSession = effectiveModel;
  if (modelForActiveSession === undefined) {
    modelForActiveSession = claim.session.requested_model ?? DEFAULT_MODEL_BY_PROVIDER[claim.session.provider];
  }
  if (claim.alreadyRunning) {
    try {
      if (stableMessageId) {
        if (claim.session.status === "queued" && existingMessages?.length === 0) {
          const envelope = await appendAndPublishUserMessage({
            store,
            bus,
            sessionId: claim.session.id,
            content: turnInput.content,
            author,
            skills: skillPayloads,
            apps: promptApps,
            attachments: attachmentPayloads,
            executionContext: {
              ...executionContext,
              provider: claim.session.provider,
              ...(modelForActiveSession ? { model: modelForActiveSession } : {}),
            },
            videoContext: validatedVideoContext,
            artifactContext: body.artifactContext,
            brief: turnInput.brief,
            messageId: attachmentMessageId,
          });
          studioRetryPersisted = true;
          if (promptSkills.length > 0) {
            if (!taskRow.team_id) throw new ValidationError("skills can only be used in team chats");
            await bindPromptSkills(pool, {
              skills: promptSkills,
              teamId: taskRow.team_id,
              messageId: envelope.id,
              userId: ctx.userId,
            });
          }
          await publishQueuedLifecycle({ store, bus, sessionId: claim.session.id, afterSeq: envelope.seq });
          await queue.enqueueAgentTurn({
            sessionId: claim.session.id,
            taskId: body.taskId,
            messageId: envelope.id,
            acceptedAtStopGeneration: agentSessionStopGeneration(claim.session),
            actorUserId: ctx.userId,
            model: modelForActiveSession,
            imageModel: turnInput.imageModel,
            videoModel: turnInput.videoModel,
            reasoningEffort: turnInput.reasoningEffort,
            authSourceOverride: body.authSourceOverride,
            ...(studioMediaPolicy ? { studioMediaPolicy } : {}),
          });
          notifyUserMessageTitleHook(options.onUserMessage, { taskId: body.taskId, sessionId: claim.session.id });
          return {
            kind: "accepted",
            sessionId: claim.session.id,
            messageId: envelope.id,
            queued: false,
            replay: false,
          };
        }
      }
      if (claim.session.status === "running") {
        const messageId = attachmentMessageId;
        const followUpFields = queuedFollowUpFields({
          session: claim.session,
          teamId: taskRow.team_id,
          userId: ctx.userId,
          promptSkills,
        });
        await queue.enqueueAgentTurn({
          sessionId: claim.session.id,
          taskId: body.taskId,
          messageId,
          actorUserId: ctx.userId,
          queuedUserMessage: turnInput.content,
          queuedUserAuthor: author,
          queuedUserSkills: skillPayloads,
          ...followUpFields,
          queuedUserApps: promptApps,
          queuedUserAttachments: attachmentPayloads,
          queuedVideoContext: validatedVideoContext,
          queuedArtifactContext: body.artifactContext,
          requestedProvider: executionRoute.requestedProvider,
          ...(executionRoute.requestedModel ? { requestedModel: executionRoute.requestedModel } : {}),
          routingReason: executionRoute.reason,
          routeDecision: serializeRouteDecision(decision),
          // Its message is written at pickup; it must still record the team admitted now.
          payerTeamId: executionContext[AGENT_MESSAGE_PAYER_TEAM_FIELD],
          model: modelForActiveSession,
          imageModel: turnInput.imageModel,
          videoModel: turnInput.videoModel,
          reasoningEffort: turnInput.reasoningEffort,
          authSourceOverride: body.authSourceOverride,
          ...(studioMediaPolicy ? { studioMediaPolicy } : {}),
        });
        studioRetryPersisted = true;
        return {
          kind: "accepted",
          sessionId: claim.session.id,
          messageId,
          queued: true,
          replay: false,
        };
      }
      throw new IdempotencyConflictError(`agent_busy:${body.taskId}`, claim.session.id);
    } catch (error) {
      await releaseUndurableAttachmentReservations();
      if (studioRetryClaim && !studioRetryPersisted) {
        await rollbackStudioRetryClaim(pool, claim.session.id, studioRetryClaim).catch((rollbackError) => {
          compactLog.warn("failed to rollback Studio retry claim after queued enqueue failure", {
            session_id: claim.session.id,
            error_type: rollbackError instanceof Error ? rollbackError.name : "non_error_throw",
          });
        });
      }
      throw error;
    }
  }
  const session = claim.session;
  const resolvedModel = effectiveModel ?? session.requested_model ?? DEFAULT_MODEL_BY_PROVIDER[session.provider];
  let persistedMessageSeq: number | null = null;

  try {
    if (turnInput.provider && turnInput.provider !== taskRow.agent_provider) {
      // Persist the user's ACTUAL selection, never the post-routing provider —
      // Cursor-first routing is per-turn, so a claude turn transiently routed
      // to cursor must not silently rewrite the task's stored default to cursor.
      await pool.query(`UPDATE tasks SET agent_provider = $1, updated_at = now() WHERE id = $2`, [
        requestedProvider,
        body.taskId,
      ]);
    }
    const envelope = await appendUserMessage({
      store,
      sessionId: session.id,
      content: turnInput.content,
      author,
      skills: skillPayloads,
      apps: promptApps,
      attachments: attachmentPayloads,
      executionContext: { ...executionContext, model: resolvedModel },
      videoContext: validatedVideoContext,
      artifactContext: body.artifactContext,
      brief: turnInput.brief,
      messageId: attachmentMessageId,
    });
    persistedMessageSeq = envelope.seq;
    studioRetryPersisted = true;
    if (promptSkills.length > 0) {
      if (!taskRow.team_id) throw new ValidationError("skills can only be used in team chats");
      await bindPromptSkills(pool, {
        skills: promptSkills,
        teamId: taskRow.team_id,
        messageId: envelope.id,
        userId: ctx.userId,
      });
    }

    await queueClaimedFirstTurn(
      { pool, store, queue, bus, onUserMessage: options.onUserMessage },
      {
        session,
        taskId: body.taskId,
        message: envelope,
        afterSeq: envelope.seq,
        executionProfile,
        actorUserId: ctx.userId,
        model: resolvedModel,
        imageModel: turnInput.imageModel,
        videoModel: turnInput.videoModel,
        reasoningEffort: turnInput.reasoningEffort,
        authSourceOverride: body.authSourceOverride,
        studioMediaPolicy,
        publishFirst: [envelope],
      },
    );

    return {
      kind: "accepted",
      sessionId: session.id,
      messageId: envelope.id,
      queued: false,
      ...(sourceSessionId ? { freshAttempt: sourceSessionId !== session.id } : {}),
      replay: false,
    };
  } catch (err) {
    if (studioRetryClaim && !studioRetryPersisted) {
      await rollbackStudioRetryClaim(pool, session.id, studioRetryClaim).catch((error) => {
        // Cleanup steps are independent: a transient retry-claim rollback
        // failure must not strand an attachment reservation whose message
        // was already removed by the transaction rollback below.
        compactLog.warn("failed to rollback Studio retry claim after enqueue failure", {
          session_id: session.id,
          error_type: error instanceof Error ? error.name : "non_error_throw",
        });
      });
    }
    // This path appends the user message before it enqueues, and the claim
    // release deletes it again from `persistedMessageSeq`. Probing durability
    // first therefore saw a message that was about to disappear and kept a
    // reservation nothing references any more — which permanently rejected
    // the file ("chat attachment is reserved for another turn"). Release the
    // claim first so the probe reads the settled outcome.
    await releaseAgentSessionTurnClaim(pool, claim.releaseToken, { fromMessageSeq: persistedMessageSeq }).catch(
      () => {},
    );
    // The claim rollback removes the just-appended message. Only then can
    // the reservation helper prove the attachment binding is not durable
    // and safely release it for a later retry.
    await releaseUndurableAttachmentReservations();
    throw err;
  }
}

export async function submitAgentTurnCore(
  deps: SubmitAgentTurnDeps,
  input: AgentMessageFullInput,
): Promise<SubmitAgentTurnResult> {
  // A brief's reserved slot goes back when the send then fails: the cap counts accepted messages.
  const briefSlot: { reservedFor: string | null } = { reservedFor: null };
  try {
    return await submitAgentTurnCoreImpl(deps, input, briefSlot);
  } catch (error) {
    if (briefSlot.reservedFor) await releaseHumanBriefingMessage(deps.pool, briefSlot.reservedFor);
    if (error instanceof IdempotencyConflictError) {
      return { kind: "busy", runningSessionId: error.existingRunId, error };
    }
    if (error instanceof ForbiddenError) return { kind: "forbidden", error };
    if (error instanceof NotFoundError) return { kind: "not_found", error };
    if (error instanceof ValidationError) return { kind: "validation", error };
    if (error instanceof ConflictError) return { kind: "conflict", error };
    if (error instanceof WorkerError && error.code === "BILLING_QUOTA_EXCEEDED") {
      return { kind: "quota", code: "BILLING_QUOTA_EXCEEDED", error };
    }
    if (error instanceof WorkerError) return { kind: "rejected", error };
    throw error;
  }
}

export async function submitAgentTurn(
  deps: SubmitAgentTurnDeps,
  input: SubmitAgentTurnInput,
): Promise<SubmitAgentTurnResult> {
  return submitAgentTurnCore(
    { ...deps, executionProfile: input.executionProfile },
    {
      ctx: input.ctx,
      idempotencyKey: input.idempotencyKey,
      taskId: input.taskId,
      content: input.message,
      ...(input.requestedProvider ? { provider: input.requestedProvider } : {}),
      skillIds: [],
      skillPlacements: [],
      appIds: [],
      attachments: [],
      retryOfMessageId: undefined,
      authSourceOverride: undefined,
      author: input.author,
    },
  );
}
