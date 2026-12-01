import { randomUUID } from "node:crypto";
import { buildBudgetPauseSnapshot } from "@/agent/budget-pause-snapshot.ts";
import { buildBudgetWrapUpMessage, isSessionBudgetQuestion, sessionBudgetDecision } from "@/agent/budget-question.ts";
import {
  AGENT_MESSAGE_PAYER_TEAM_FIELD,
  type AgentMessageExecutionContext,
  parseAgentMessageExecutionContext,
  STUDIO_MEDIA_POLICY_STANDARD,
  type StudioMediaPolicy,
} from "@/agent/message-execution-context.ts";
import { assertRequestedEffortSupported } from "@/agent/model-capabilities/admission.ts";
import { capabilityRow, runnableModelId } from "@/agent/model-capabilities/catalog.ts";
import { readTrialModelPolicy, type TrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import { STUDIO_EFFORTS, type StudioEffort } from "@/agent/model-capabilities/types.ts";
import {
  BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX,
  BUILD_PREFLIGHT_SESSION_BUDGET_USD,
  parseBuildPreflightQuestionSource,
  preflightDecision,
} from "@/agent/preflight-question.ts";
import { markQuestionResumeQueued } from "@/agent/question-handoff.ts";
import type { AgentQuestionRuntime, PendingAgentQuestion } from "@/agent/questions.ts";
import {
  answer,
  deriveQuestionAnswerMessageId,
  emitRunningLifecycle,
  listPending,
  loadQuestion,
  markQuestionResumed,
} from "@/agent/questions.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { syncTaskStatusFromSession } from "@/agent/task-status-sync.ts";
import { loadStandingTurnSelection, standingReasoningTier } from "@/api/lib/standing-turn-selection.ts";
import { authorizeStudioMediaPolicy } from "@/api/lib/studio-media-policy.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionOwnerOrAdmin, requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { type AgentMessageQueue, authorFromContext } from "@/api/routes/agent-message.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import type { DurableSessionBudgetGuard } from "@/queue/session-cost-guard.ts";
import { DatabaseError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

interface AnswerQuestionBody {
  selectedOptionIds: string[];
  freeText: string | null;
}

/** The wire key naming the tiers a person may pick when the standing one cannot run. */
export const REASONING_EFFORT_CHOICES_FIELD = "reasoning_effort_choices";

/**
 * The standing tier cannot run, and these are the tiers the person may pick
 * instead (#2988). The pick is made in the composer, after Stop, so the chat
 * door admits it: an answer resumes a turn that was already admitted and never
 * carries a tier of its own. `WorkerError.toJSON` drops `fields`, so the
 * choices ride in their own key, as `FreezeRejectedError` does for its reasons.
 */
class ReasoningTierChoiceRequiredError extends ValidationError {
  constructor(
    refusal: ValidationError,
    private readonly choices: readonly StudioEffort[],
  ) {
    super(refusal.message, refusal.fields);
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), [REASONING_EFFORT_CHOICES_FIELD]: this.choices };
  }
}

/**
 * The tiers the person may pick on `model`, lowest first: the ones its row
 * offers, at or under their free trial's ceiling when they are on one.
 */
function pickableEfforts(model: string, trial: TrialModelPolicy | null): StudioEffort[] {
  const offered = capabilityRow(model)?.effort.selectable ?? [];
  return STUDIO_EFFORTS.filter(
    (tier) =>
      offered.includes(tier) && (!trial || STUDIO_EFFORTS.indexOf(tier) <= STUDIO_EFFORTS.indexOf(trial.maxEffort)),
  );
}

export function createAgentQuestionHandler(
  pool: PgPool,
  store: AgentSessionStore,
  runtime: AgentQuestionRuntime,
  queue: AgentMessageQueue,
  sessionBudgetGuard?: DurableSessionBudgetGuard,
  billingService?: Pick<BillingService, "checkQuota">,
) {
  return {
    async list(_req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      await requireAgentSessionViewer(pool, sessionId, ctx);
      const session = await store.getById(sessionId);
      if (!session) throw new NotFoundError("Session", sessionId);
      const questions = await listPending(pool, sessionId);
      return jsonResponse({ items: questions });
    },

    async answer(req: Request, sessionId: string, questionId: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      if (!isValidUUID(questionId)) throw new ValidationError("question_id must be a valid UUID");
      await requireAgentSessionOwnerOrAdmin(pool, sessionId, ctx);
      const session = await store.getById(sessionId);
      if (!session) throw new NotFoundError("Session", sessionId);
      const body = validateAnswerBody(await readJsonBody<unknown>(req));
      const question = await loadQuestion(pool, sessionId, questionId);
      if (!question) throw new NotFoundError("Agent question", questionId);
      const requestedProviderResume = questionAnswerResumesProvider(question, body.selectedOptionIds);
      const answeredWithoutProviderResume =
        question.status === "answered" && !questionAnswerResumesProvider(question, question.selectedOptionIds);
      // A resume re-runs the turn this chat already stands on, so it has to
      // carry the same reasoning tier. Unlike the model, which the worker falls
      // back to `agent_sessions.requested_model` for, the queue payload is the
      // ONLY place a tier reaches the turn: omitting it does not "use the
      // default", it switches extended thinking off for Sonnet/Haiku and drops
      // `model_reasoning_effort` for Codex, at a tier the user never chose.
      //
      // Read and re-check it BEFORE the answer mutates anything: a tier the
      // catalog no longer lets that model express is refused here, where
      // nothing has been answered, bumped, or queued, rather than after the
      // budget allowance has already moved. Build preflight is excluded because
      // it carries its own frozen tier from the turn it interrupted.
      //
      // The answer never changes the tier: it resumes a turn that was already
      // admitted, so a tier it carried would run past the team allowlist, the
      // route decision and the free trial. When the standing tier is one the
      // model no longer runs (#2988), the refusal names the tiers it does run;
      // the person stops the agent and picks one in the composer, whose turn
      // goes through admission like every other door.
      const standingTier =
        requestedProviderResume && !isBuildPreflightQuestion(question)
          ? standingReasoningTier(await loadStandingTurnSelection(pool, sessionId))
          : undefined;
      if (standingTier) {
        // Judged by the row a new turn runs for that model, as the comment and
        // chat doors judge it (a retired id runs as its successor): a GLM 5.2
        // chat at Low is admitted, since GLM 5.3 runs Low (#2988).
        const runModel = standingTier.model === undefined ? undefined : runnableModelId(standingTier.model);
        try {
          assertRequestedEffortSupported(runModel, standingTier.provider, standingTier.effort);
        } catch (error) {
          if (!(error instanceof ValidationError) || runModel === undefined) throw error;
          const choices = pickableEfforts(runModel, await readTrialModelPolicy(pool, ctx.userId));
          throw choices.length > 0 ? new ReasoningTierChoiceRequiredError(error, choices) : error;
        }
      }
      const resumeReasoningEffort = standingTier ? { reasoningEffort: standingTier.effort } : {};
      const loadSessionMessage = store.loadMessage?.bind(store);
      if (!loadSessionMessage) throw new DatabaseError("Targeted agent message lookup is unavailable");
      const answeredMessageLookups = new Map<string, Promise<AgentEventEnvelope | null>>();
      const loadAnsweredMessage = (messageId: string | null): Promise<AgentEventEnvelope | null> => {
        if (!messageId) return Promise.resolve(null);
        const existing = answeredMessageLookups.get(messageId);
        if (existing) return existing;
        const pending = loadSessionMessage(sessionId, messageId);
        answeredMessageLookups.set(messageId, pending);
        return pending;
      };
      const durableAnsweredMessage = await loadAnsweredMessage(question.answeredMessageId);
      const hasDurableAnsweredMessage = Boolean(durableAnsweredMessage);
      // An answer stored before its question row linked it: the repair below must match it exactly.
      // Read past the memo, which must not keep this pre-repair miss for the id the repair links.
      const unlinkedAnsweredMessage =
        question.status === "answered" && !question.answeredMessageId
          ? await loadSessionMessage(sessionId, deriveQuestionAnswerMessageId(question))
          : null;
      let studioMediaPolicy: StudioMediaPolicy | undefined;
      // The team the resumed turn is admitted against, recorded with the media authority.
      let payerTeamId: string | null | undefined;
      if (
        requestedProviderResume &&
        durableAnsweredMessage &&
        hasDurableProviderResumeAuthority(durableAnsweredMessage, question, session.provider, true)
      ) {
        studioMediaPolicy = STUDIO_MEDIA_POLICY_STANDARD;
        // A replay keeps the team the durable answer recorded, so it matches that answer exactly.
        payerTeamId = recordedAnswerPayerTeamId(durableAnsweredMessage);
      } else if (requestedProviderResume && !hasDurableAnsweredMessage && billingService) {
        // Only billing mints Studio media funding. Without it (self-hosted
        // servers) the answer resumes unfunded, exactly like a plain chat message.
        const task = await pool.query<{ team_id: string | null }>(`SELECT team_id FROM tasks WHERE id = $1`, [
          session.task_id,
        ]);
        // The team is decided once, when the answer is first stored: a repair keeps the one the
        // stored answer recorded, even for a requester who pays with another team now.
        payerTeamId = unlinkedAnsweredMessage
          ? recordedAnswerPayerTeamId(unlinkedAnsweredMessage)
          : task.rows[0]
            ? await resolveTurnPayerTeamId(pool, { taskId: session.task_id, teamId: task.rows[0].team_id }, ctx.userId)
            : undefined;
        studioMediaPolicy = await authorizeStudioMediaPolicy(billingService, ctx.userId, payerTeamId, session.task_id);
      }
      const result = await answer(runtime, {
        sessionId,
        questionId,
        selectedOptionIds: body.selectedOptionIds,
        freeText: body.freeText,
        author: authorFromContext(ctx),
        ...(studioMediaPolicy ? { studioMediaPolicy, provider: session.provider, payerTeamId } : {}),
        ...(requestedProviderResume || answeredWithoutProviderResume ? {} : { allowAnsweredEnvelopeRepair: false }),
        ...(isSessionBudgetQuestion(question) ? { resolveLiveAnswer: false } : {}),
      });
      let liveResolved = result.liveResolved;

      const requireDurableProviderResumeAuthority = async (): Promise<void> => {
        if (!result.alreadyAnswered) return;
        const answeredMessage = await loadAnsweredMessage(result.question.answeredMessageId);
        if (
          !answeredMessage ||
          !hasDurableProviderResumeAuthority(
            answeredMessage,
            result.question,
            session.provider,
            Boolean(billingService),
          )
        ) {
          throw new DatabaseError("Answered question is missing durable Studio media authority for provider resume");
        }
      };

      let resumeQueued = false;
      if (isSessionBudgetQuestion(result.question)) {
        const decision = sessionBudgetDecision(result.answer.selectedOptionIds);
        if (decision === "continue") {
          // A Wrap-up request that lost the answer CAS must not inherit the
          // winner's Continue authority or mutate its resume state.
          if (!requestedProviderResume) {
            return jsonResponse({
              questionId,
              status: "answered",
              selectedOptionIds: result.answer.selectedOptionIds,
              freeText: result.answer.freeText,
              alreadyAnswered: result.alreadyAnswered,
              liveResolved,
              resumeQueued,
            });
          }
          // A concurrent observer can see the answered decision while the CAS
          // owner is still durably inserting/attaching the canonical envelope.
          // It owns no mutation and must not race the owner's atomic bump.
          if (!result.effectOwner && !result.question.answeredMessageId) {
            return answeredQuestionResponse(questionId, result, resumeQueued);
          }
          await requireDurableProviderResumeAuthority();
          if (!sessionBudgetGuard) {
            throw new DatabaseError("Session budget guard is not configured for question answers");
          }
          if (!sessionBudgetGuard.bumpForQuestionResume) {
            throw new DatabaseError("Session budget guard cannot atomically resume a budget question");
          }
          // Each Continue request completed quota authorization above. This
          // one statement is the durable winner: it bumps the allowance and
          // marks this question resumed together, or neither mutation happens.
          const resumeClaimed = (await sessionBudgetGuard.bumpForQuestionResume(sessionId, questionId)) === "bumped";
          if (!resumeClaimed) {
            // The atomic winner alone owns queue delivery and the running
            // transition. A concurrent/retried loser must not manufacture a
            // second turn or pretend the session progressed.
            return jsonResponse({
              questionId,
              status: "answered",
              selectedOptionIds: result.answer.selectedOptionIds,
              freeText: result.answer.freeText,
              alreadyAnswered: result.alreadyAnswered,
              liveResolved,
              resumeQueued,
            });
          }
          liveResolved = runtime.answerRegistry.resolve(questionId, result.answer);
          if (!liveResolved) {
            const messageId = result.envelope?.id ?? result.question.answeredMessageId;
            if (!messageId) throw new DatabaseError("Answered budget question is missing a durable answer identity");
            // The resume answer id is the queue job identity. Re-enqueueing
            // that exact id is the existing idempotent replay contract; the
            // generic queued-user-message lookup intentionally does not apply
            // to question resumes.
            await queue.enqueueAgentTurn({
              sessionId,
              taskId: session.task_id,
              messageId,
              actorUserId: ctx.userId,
              ...resumeReasoningEffort,
            });
            resumeQueued = true;
          }
          if (resumeQueued) {
            await markQuestionResumeQueued(pool, sessionId, session.task_id, runtime);
          } else {
            await store.setStatus(sessionId, "running");
            await syncTaskStatusFromSession(pool, session.task_id, "running");
          }
        } else {
          if (!result.effectOwner) return answeredQuestionResponse(questionId, result, resumeQueued);
          await appendBudgetWrapUp(runtime, sessionId);
          await store.setStatus(sessionId, "interrupted");
          await syncTaskStatusFromSession(pool, session.task_id, "interrupted");
          await markQuestionResumed(pool, sessionId, questionId);
        }
      } else {
        if (isBuildPreflightQuestion(result.question)) {
          const resumePayload = parseBuildPreflightQuestionSource(result.question.toolUseId ?? "");
          if (!resumePayload) {
            throw new DatabaseError("Build preflight question is missing valid resume metadata");
          }
          const decision = preflightDecision(result.answer.selectedOptionIds);
          const requestedDecision = preflightDecision(body.selectedOptionIds);
          // A loser must never inherit a competing provider-resuming decision:
          // each Confirm is quota-authorized before CAS, but only the exact
          // durable Confirm request may set budget or enqueue the original turn.
          if (decision !== requestedDecision) {
            return jsonResponse({
              questionId,
              status: "answered",
              selectedOptionIds: result.answer.selectedOptionIds,
              freeText: result.answer.freeText,
              alreadyAnswered: result.alreadyAnswered,
              liveResolved,
              resumeQueued,
            });
          }
          if (decision === "confirm") {
            await requireDurableProviderResumeAuthority();
            if (!result.effectOwner) {
              return answeredQuestionResponse(questionId, result, resumeQueued);
            }
            if (!sessionBudgetGuard?.setBudget) {
              throw new DatabaseError("Session budget guard cannot set the build preflight estimate");
            }
            await sessionBudgetGuard.setBudget(sessionId, BUILD_PREFLIGHT_SESSION_BUDGET_USD);
            await queue.enqueueAgentTurn({
              sessionId,
              taskId: session.task_id,
              messageId: resumePayload.messageId,
              actorUserId: ctx.userId,
              ...((resumePayload.model ?? session.requested_model)
                ? { model: resumePayload.model ?? session.requested_model ?? undefined }
                : {}),
              ...(resumePayload.imageModel ? { imageModel: resumePayload.imageModel } : {}),
              ...(resumePayload.videoModel ? { videoModel: resumePayload.videoModel } : {}),
              ...(resumePayload.reasoningEffort ? { reasoningEffort: resumePayload.reasoningEffort } : {}),
            });
            resumeQueued = true;
            await markQuestionResumeQueued(pool, sessionId, session.task_id, runtime);
            await markQuestionResumed(pool, sessionId, questionId);
          } else {
            if (!result.effectOwner) return answeredQuestionResponse(questionId, result, resumeQueued);
            await store.setStatus(sessionId, "interrupted");
            await syncTaskStatusFromSession(pool, session.task_id, "interrupted");
            await markQuestionResumed(pool, sessionId, questionId);
          }
        } else {
          if (requestedProviderResume) await requireDurableProviderResumeAuthority();
          if (!result.effectOwner) {
            return answeredQuestionResponse(questionId, result, resumeQueued);
          }
          if (!liveResolved) {
            const messageId = result.envelope?.id ?? result.question.answeredMessageId;
            if (messageId) {
              await queue.enqueueAgentTurn({
                sessionId,
                taskId: session.task_id,
                messageId,
                actorUserId: ctx.userId,
                ...resumeReasoningEffort,
              });
              resumeQueued = true;
            }
          }
          if (resumeQueued) {
            await markQuestionResumeQueued(pool, sessionId, session.task_id, runtime);
          } else {
            const currentSession = await store.getById(sessionId);
            if (
              currentSession?.status !== "interrupted" &&
              currentSession?.status !== "error" &&
              currentSession?.status !== "archived"
            ) {
              await store.setStatus(sessionId, "running");
              await syncTaskStatusFromSession(pool, session.task_id, "running");
              if (liveResolved) await emitRunningLifecycle(runtime, sessionId);
            }
          }
          await markQuestionResumed(pool, sessionId, questionId);
        }
      }

      return jsonResponse({
        questionId,
        status: "answered",
        selectedOptionIds: result.answer.selectedOptionIds,
        freeText: result.answer.freeText,
        alreadyAnswered: result.alreadyAnswered,
        liveResolved,
        resumeQueued,
      });
    },
  };
}

/** The paying team a stored answer recorded, or undefined when it recorded none (or is unreadable). */
function recordedAnswerPayerTeamId(message: AgentEventEnvelope): string | undefined {
  try {
    return parseAgentMessageExecutionContext({ ...message.content })?.[AGENT_MESSAGE_PAYER_TEAM_FIELD];
  } catch {
    return undefined;
  }
}

function hasDurableProviderResumeAuthority(
  message: AgentEventEnvelope,
  question: PendingAgentQuestion,
  provider: AgentMessageExecutionContext["provider"],
  requireStudioMediaPolicy: boolean,
): boolean {
  if (
    message.role !== "user" ||
    message.message_type !== "agent_answer" ||
    message.content.type !== "agent_answer" ||
    message.content.questionId !== question.id ||
    !sameStringArray(message.content.selectedOptionIds, question.selectedOptionIds) ||
    (message.content.freeText ?? null) !== question.freeText
  ) {
    return false;
  }
  if (!requireStudioMediaPolicy) return true;
  try {
    const executionContext = parseAgentMessageExecutionContext({ ...message.content });
    return executionContext?.provider === provider && executionContext.studioMediaPolicy?.kind === "standard";
  } catch {
    return false;
  }
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function answeredQuestionResponse(
  questionId: string,
  result: Awaited<ReturnType<typeof answer>>,
  resumeQueued: boolean,
): Response {
  return jsonResponse({
    questionId,
    status: "answered",
    selectedOptionIds: result.answer.selectedOptionIds,
    freeText: result.answer.freeText,
    alreadyAnswered: result.alreadyAnswered,
    liveResolved: result.liveResolved,
    resumeQueued,
  });
}

/**
 * Whether this question froze the route of the turn it interrupted.
 *
 * A build preflight resumes from its own payload — model, media models and
 * reasoning tier as the original admitted turn carried them — so it must not
 * also inherit the chat's standing tier.
 */
function isBuildPreflightQuestion(question: PendingAgentQuestion): boolean {
  return question.toolUseId?.startsWith(BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX) === true;
}

function questionAnswerResumesProvider(question: PendingAgentQuestion, selectedOptionIds: readonly string[]): boolean {
  if (isBuildPreflightQuestion(question)) {
    return preflightDecision(selectedOptionIds) === "confirm";
  }
  if (isSessionBudgetQuestion(question)) {
    return sessionBudgetDecision(selectedOptionIds) === "continue";
  }
  return true;
}

async function appendBudgetWrapUp(runtime: AgentQuestionRuntime, sessionId: string): Promise<void> {
  const snapshot = buildBudgetPauseSnapshot(await runtime.store.loadMessages(sessionId));
  const envelope: AgentEventEnvelope = {
    id: randomUUID(),
    session_id: sessionId,
    seq: (await runtime.store.latestSeq(sessionId)) + 1,
    role: "assistant",
    message_type: "message",
    content: {
      type: "message",
      role: "assistant",
      text: buildBudgetWrapUpMessage(snapshot),
    },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
  await runtime.store.appendMessage(envelope);
  runtime.bus.publish(envelope);
}

function validateAnswerBody(body: unknown): AnswerQuestionBody {
  if (!body || typeof body !== "object") {
    throw new ValidationError("body must be a JSON object");
  }
  const b = body as Record<string, unknown>;
  const selectedRaw = Array.isArray(b.selectedOptionIds)
    ? b.selectedOptionIds
    : Array.isArray(b.selected_option_ids)
      ? b.selected_option_ids
      : [];
  if (!selectedRaw.every((value) => typeof value === "string")) {
    throw new ValidationError("selectedOptionIds must be an array of strings", {
      selectedOptionIds: "array of strings",
    });
  }
  const freeTextRaw = b.freeText ?? b.free_text;
  if (freeTextRaw !== undefined && freeTextRaw !== null && typeof freeTextRaw !== "string") {
    throw new ValidationError("freeText must be a string", { freeText: "string" });
  }
  return {
    selectedOptionIds: selectedRaw as string[],
    freeText: typeof freeTextRaw === "string" ? freeTextRaw : null,
  };
}
