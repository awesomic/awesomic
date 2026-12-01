import { syncLegacyTaskWorkItem, withWorkItemTransaction } from "@/tasks/work-item-dual-write.ts";
/**
 * POST /tasks/:taskId/start — Start task.
 *
 * Releases a billing hold (`agent/task-billing-hold.ts`) and queues the task's saved first
 * message as its first turn: the normal agent turn, or the `human_briefing` turn for a
 * Talent task. The account must be able to run now; otherwise it answers the same 402 a
 * send would, and nothing changes. A Talent brief is Studio-funded, so a brief held before
 * that (for the sender's Agent plan) starts with no plan at all. A double click queues one turn.
 *
 * The saved message is admitted again exactly as a first send would be (quota, route,
 * skills, attachments), so a model or plan that changed since the hold is decided now,
 * not replayed from then. The release and the claim are one transaction.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { type AgentExecutionProfile, assertSourcePurposeProfile } from "@/agent/execution-profile.ts";
import {
  AgentSessionMustReuseMismatchError,
  type AgentSessionStore,
  claimAgentSessionForTurn,
  releaseAgentSessionTurnClaim,
} from "@/agent/session.ts";
import {
  releaseTaskBillingHold,
  TASK_HOLD_REASON_BILLING,
  TASK_NOT_HELD_MESSAGE,
  TaskNotHeldError,
} from "@/agent/task-billing-hold.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { AgentMessageTitleHook } from "@/api/lib/agent-message-effects.ts";
import { loadAgentMessageRetrySource, resolveRetryRequestedIdentity } from "@/api/lib/agent-message-retry.ts";
import { queueClaimedFirstTurn } from "@/api/lib/agent-turn-first-enqueue.ts";
import { plannerBriefSessionId } from "@/api/lib/agent-turn-planner-brief.ts";
import {
  type AgentMessageBody,
  type AgentMessageQueue,
  assertHumanBriefingAdmission,
  releaseHumanBriefingMessage,
  reserveHumanBriefingMessage,
  resolveAgentTurnInputs,
} from "@/api/lib/agent-turn-submit-inputs.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { requireTaskEditor } from "@/api/middleware/require-owner.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { authorFromContext } from "@/api/routes/agent-message.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";

const log = createLogger("task-start");

export const TASK_START_SESSION_CHANGED_MESSAGE = "This task changed while it was waiting. Send your message again.";
export const TASK_START_CREATOR_ONLY_MESSAGE = "Only the person who created this task can start it.";
export const TASK_START_PLANNER_BRIEF_MESSAGE = "This task is sent once your trial or plan is active.";
/** A hold younger than this may still be saving its message; Start waits rather than drop it. */
const HELD_MESSAGE_SAVE_GRACE = "1 minute";

export interface TaskStartDeps {
  pool: PgPool;
  store: AgentSessionStore;
  queue: AgentMessageQueue;
  bus: ChatEventBus;
  billingService?: BillingService;
  onUserMessage?: AgentMessageTitleHook;
}

/** `started` is true when this call queued the first turn; a repeat answers false with the same turn. */
interface TaskStartResponse {
  started: boolean;
  session_id: string | null;
  message_id: string | null;
}

interface StartTaskRow {
  team_id: string | null;
  project_id: string | null;
  agent_provider: AgentProviderId;
  created_by: string | null;
  assigned_to: string | null;
  source: "agent" | "human";
  hold_reason: string | null;
}

export function createTaskStartHandler(deps: TaskStartDeps) {
  return async function handleTaskStart(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("taskId must be a valid UUID");
    await requireTaskEditor(deps.pool, taskId, ctx);
    const task = (
      await deps.pool.query<StartTaskRow>(
        `SELECT team_id, project_id, agent_provider, created_by, assigned_to, source, hold_reason FROM tasks WHERE id = $1`,
        [taskId],
      )
    ).rows[0];
    if (!task) throw new NotFoundError("Task", taskId);
    const saved = await findSavedFirstMessage(deps.pool, taskId);
    if (task.hold_reason !== TASK_HOLD_REASON_BILLING) return notHeldAnswer(deps.pool, taskId, saved);
    // Only the creator holds a task (`agent-turn-submit-inputs.ts`), so only the creator starts
    // it: the saved files and skills are theirs, and the turn is theirs to pay for.
    if (task.created_by !== ctx.userId) throw new ForbiddenError(TASK_START_CREATOR_ONLY_MESSAGE);
    // A Planner brief runs no turn: one held until a trial or a plan is paid (#4973) is sent by
    // `POST /marketplace/human-tasks/:taskId/send` once the Marketplace accepts its type.
    if (task.source === "human" && (await plannerBriefSessionId(deps.pool, taskId))) {
      throw new ConflictError(TASK_START_PLANNER_BRIEF_MESSAGE);
    }

    // A hold whose message never landed (the save failed after the hold committed) has
    // nothing to start: give the task back as a draft the person can send again. A hold
    // still inside its save gets no such treatment; the click is simply too early.
    if (!saved) {
      const released = await withWorkItemTransaction(deps.pool, async (db) => {
        const done = await releaseTaskBillingHold(db, taskId, {
          status: "draft",
          heldLongerThan: HELD_MESSAGE_SAVE_GRACE,
        });
        if (done) await syncLegacyTaskWorkItem(db, taskId, null, { stage: true });
        return done;
      });
      if (!released) throw new ConflictError("This task is still being saved. Try again in a moment.");
      return answer({ started: false, session_id: null, message_id: null });
    }

    const executionProfile: AgentExecutionProfile =
      saved.purpose === "human_briefing" ? "human_briefing" : "task_execution";
    assertSourcePurposeProfile({ source: task.source, purpose: executionProfile, profile: executionProfile });
    const source = await loadAgentMessageRetrySource(deps.pool, { taskId, messageId: saved.messageId });
    const turnInput: AgentMessageBody = {
      taskId,
      content: source.content,
      ...requestedRoute(source),
      ...(source.executionContext?.imageModel ? { imageModel: source.executionContext.imageModel } : {}),
      ...(source.executionContext?.videoModel ? { videoModel: source.executionContext.videoModel } : {}),
      ...(source.executionContext?.reasoningEffort ? { reasoningEffort: source.executionContext.reasoningEffort } : {}),
      skillIds: source.skillIds,
      skillPlacements: source.skillPlacements,
      attachments: source.attachments,
      ...(source.videoContext ? { videoContext: source.videoContext } : {}),
      ...(source.artifactContext ? { artifactContext: source.artifactContext } : {}),
    };
    const body = { ...turnInput, ctx, idempotencyKey: null, author: authorFromContext(ctx) };
    let inputs: Awaited<ReturnType<typeof resolveAgentTurnInputs>>;
    let claim: Awaited<ReturnType<typeof claimAgentSessionForTurn>>;
    // A human briefing keeps the cwd its brief was created with; a task follows today's
    // workspace authority, which is what the claim lock derives.
    let cwdPath = saved.cwdPath;
    // A Talent brief's reserved slot goes back if this start fails before the turn is queued.
    let briefSlotReserved = false;
    const releaseBriefSlot = async () => {
      if (briefSlotReserved) await releaseHumanBriefingMessage(deps.pool, taskId);
    };
    try {
      if (executionProfile === "human_briefing") await assertHumanBriefingAdmission(deps.pool, ctx, body);
      // The same admission a first send gets: a refused quota answers 402 and nothing changes.
      inputs = await resolveAgentTurnInputs({
        // Start task (and Start free trial) on a held task is an Agent turn start.
        deps: { ...deps, executionProfile, startsTrial: true },
        operationPool: deps.pool,
        task,
        body,
        turnInput,
        cursorOperationalFallback: false,
        inheritedRequestedIdentity: resolveRetryRequestedIdentity(source),
        executionProfile,
        // Saved before the trial this click may start: run it on the trial, not refuse it.
        fitSavedMessageToTrial: true,
      });
      if (executionProfile === "task_execution") cwdPath = inputs.cwdPath;
      // A Talent brief needs no Agent plan; starting it takes one of its funded messages.
      else {
        await reserveHumanBriefingMessage(deps.pool, taskId);
        briefSlotReserved = true;
      }
      // The held session never ran, so it takes today's route and workspace without archiving.
      await deps.pool.query(
        `UPDATE agent_sessions SET provider = $2, cwd_path = $3, updated_at = now()
          WHERE id = $1 AND status = 'idle' AND turn_count = 0 AND (provider <> $2 OR cwd_path <> $3)`,
        [saved.sessionId, inputs.provider, cwdPath],
      );
      claim = await claimAgentSessionForTurn(deps.pool, {
        taskId,
        provider: inputs.provider,
        cwdPath,
        requestedModel: inputs.effectiveModel ?? null,
        mustReuseSessionId: saved.sessionId,
        turnId: saved.messageId,
        purpose: executionProfile,
        releaseBillingHold: true,
        trialAdmissionUserId: ctx.userId,
      });
    } catch (error) {
      await releaseBriefSlot();
      // Another click (or a turn that already ran) cleared the hold since this one read it.
      if (error instanceof TaskNotHeldError) return notHeldAnswer(deps.pool, taskId, saved);
      // The saved message can no longer run as it was sent (a skill or model gone, the
      // session changed): give the task back as a draft so the person can send again.
      // A refused quota is not that; the hold stays and the 402 goes out.
      if (error instanceof ValidationError || error instanceof AgentSessionMustReuseMismatchError) {
        await releaseHoldToDraft(deps.pool, taskId);
      }
      if (error instanceof AgentSessionMustReuseMismatchError)
        throw new ConflictError(TASK_START_SESSION_CHANGED_MESSAGE);
      throw error;
    }
    // Another click already started it.
    if (claim.alreadyRunning) {
      await releaseBriefSlot();
      return answer({ started: false, session_id: claim.session.id, message_id: saved.messageId });
    }

    const session = claim.session;
    const resolvedModel =
      inputs.effectiveModel ?? session.requested_model ?? DEFAULT_MODEL_BY_PROVIDER[session.provider];
    let queuedAfterSeq = saved.seq;
    try {
      // The saved message carries the route decided now, which the worker re-checks at pickup.
      await deps.pool.query(
        `UPDATE agent_messages SET content = jsonb_set(content, '{executionContext}', $2::jsonb) WHERE id = $1`,
        [saved.messageId, JSON.stringify({ ...inputs.executionContext, model: resolvedModel })],
      );
      // The session's last row: rows after the saved message (a recap, a resync note) stay put.
      queuedAfterSeq = await deps.store.latestSeq(session.id);
      await queueClaimedFirstTurn(
        { pool: deps.pool, store: deps.store, queue: deps.queue, bus: deps.bus, onUserMessage: deps.onUserMessage },
        {
          session,
          taskId,
          message: { id: saved.messageId, seq: saved.seq },
          afterSeq: queuedAfterSeq,
          executionProfile,
          actorUserId: ctx.userId,
          model: resolvedModel,
          imageModel: turnInput.imageModel,
          videoModel: turnInput.videoModel,
          reasoningEffort: inputs.reasoningEffort,
          studioMediaPolicy: inputs.studioMediaPolicy,
        },
      );
      return answer({ started: true, session_id: session.id, message_id: saved.messageId });
    } catch (error) {
      await releaseBriefSlot();
      // Back to held: removes only what this start wrote, after the rows it found. Its
      // execution context keeps this start's route; the next start rewrites it anyway.
      await releaseAgentSessionTurnClaim(deps.pool, claim.releaseToken, { fromMessageSeq: queuedAfterSeq + 1 }).catch(
        (releaseError) => {
          log.warn("failed to release a Start task claim", {
            task_id: taskId,
            error_type: releaseError instanceof Error ? releaseError.name : "non_error_throw",
          });
        },
      );
      throw error;
    }
  };
}

/** The user's own ask recorded on the saved message, so admission decides the route afresh. */
function requestedRoute(source: Awaited<ReturnType<typeof loadAgentMessageRetrySource>>) {
  const requested = resolveRetryRequestedIdentity(source);
  return { provider: requested.provider, ...(requested.model ? { model: requested.model } : {}) };
}

interface SavedFirstMessage {
  messageId: string;
  sessionId: string;
  seq: number;
  purpose: string;
  cwdPath: string;
}

/** The held message: the latest user message of the task's live session. */
async function findSavedFirstMessage(pool: PgPool, taskId: string): Promise<SavedFirstMessage | null> {
  const result = await pool.query<{
    message_id: string;
    session_id: string;
    seq: string | number;
    purpose: string | null;
    cwd_path: string;
  }>(
    `SELECT m.id AS message_id, s.id AS session_id, m.seq, s.purpose, s.cwd_path
       FROM agent_sessions s
       JOIN agent_messages m ON m.session_id = s.id AND m.role = 'user' AND m.message_type = 'message'
      WHERE s.task_id = $1 AND s.status <> 'archived'
      ORDER BY s.created_at DESC, m.seq DESC
      LIMIT 1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    messageId: row.message_id,
    sessionId: row.session_id,
    seq: Number(row.seq),
    purpose: row.purpose ?? "task_execution",
    cwdPath: row.cwd_path,
  };
}

/** Gives a held task back as a sendable draft; its saved message stays in the chat. */
async function releaseHoldToDraft(pool: PgPool, taskId: string): Promise<void> {
  await withWorkItemTransaction(pool, async (db) => {
    await releaseTaskBillingHold(db, taskId, { status: "draft" });
    await syncLegacyTaskWorkItem(db, taskId, null, { stage: true });
  }).catch((error) => {
    log.warn("failed to release a billing hold to draft", {
      task_id: taskId,
      error_type: error instanceof Error ? error.name : "non_error_throw",
    });
  });
}

/**
 * A task that is not held: a repeat of a start that already ran (or is mid-way, between
 * its claim and its queued row) answers with that turn.
 */
async function notHeldAnswer(pool: PgPool, taskId: string, saved: SavedFirstMessage | null): Promise<Response> {
  if (saved) {
    const started = await pool.query(
      `SELECT 1 FROM agent_sessions s
        WHERE s.id = $1
          AND (s.status IN ('queued', 'running', 'awaiting_user', 'compacting')
               OR EXISTS (SELECT 1 FROM agent_messages m
                           WHERE m.session_id = s.id AND m.message_type = 'lifecycle' AND m.seq > $2))
        LIMIT 1`,
      [saved.sessionId, saved.seq],
    );
    if (started.rows.length > 0) {
      return answer({ started: false, session_id: saved.sessionId, message_id: saved.messageId });
    }
  }
  log.info("start refused: task is not on billing hold", { task_id: taskId });
  throw new ConflictError(TASK_NOT_HELD_MESSAGE);
}

function answer(body: TaskStartResponse): Response {
  return jsonResponse(body);
}

export interface TaskStartRouteDeps {
  pool: PgPool;
  agentSessionStore?: AgentSessionStore;
  agentMessageQueue?: AgentMessageQueue;
  chatEventBus?: ChatEventBus;
  billingService?: BillingService;
  agentMessageTitleHook?: AgentMessageTitleHook;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}

/** Mounted where turns can be queued, beside the message routes it mirrors. */
export function createTaskStartRouteEntries(deps: TaskStartRouteDeps): RouteEntry<AuthContext>[] {
  if (!deps.agentSessionStore || !deps.agentMessageQueue || !deps.chatEventBus) return [];
  const start = createTaskStartHandler({
    pool: deps.pool,
    store: deps.agentSessionStore,
    queue: deps.agentMessageQueue,
    bus: deps.chatEventBus,
    billingService: deps.billingService,
    onUserMessage: deps.agentMessageTitleHook,
  });
  return [
    {
      id: "tasks.start",
      method: "POST",
      path: "/tasks/:taskId(uuid)/start",
      access: "auth",
      handler: (req, routeCtx) =>
        withErrorHandler(deps.withAuth((authedReq, ctx) => start(authedReq, routeCtx.params.taskId ?? "", ctx)))(req),
    },
  ];
}
