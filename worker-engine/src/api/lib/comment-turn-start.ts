/**
 * Starting an agent turn from a comment — the shared front half of every
 * Send-to-AI door.
 *
 * Three routes queue a turn from a pin: single Send-to-AI, batched Send-to-AI,
 * and the legacy element-comment route. All three used to repeat the same
 * claim/publish/busy sequence verbatim, and all three repeated the same
 * omission: no route admission at all. They picked a provider straight from the
 * request body or the task's stored default and queued it, so a selection
 * `POST /agent/message` refuses could still reach a provider, and a Cursor
 * comment turn never met `assertCursorTurnAllowed` — the guard that documents
 * itself as the single gate shared by EVERY turn-entry path.
 *
 * Edit access is checked here first, not trusted to each route: a comment turn
 * bills a turn and writes the project as the task's creator, so a view-only
 * member who may leave comments must not be able to run one through any door.
 * Admission then runs BEFORE the session is claimed and before the task's stored
 * provider is rewritten, so a refused selection leaves nothing behind. What it
 * decides then governs the turn: the session is claimed on the EFFECTIVE
 * provider and model, and the same route is recorded on the user message so the
 * transcript shows what actually ran rather than what was asked for.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  AGENT_MESSAGE_BILLING_IDENTITY_FIELD,
  AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD,
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  AGENT_MESSAGE_ROUTE_DECISION_FIELD,
  AGENT_MESSAGE_ROUTING_REASON_FIELD,
  type AgentMessageExecutionContext,
  type StudioMediaPolicy,
} from "@/agent/message-execution-context.ts";
import { serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { type AgentSession, type AgentSessionTurnClaimToken, claimAgentSessionForTurn } from "@/agent/session.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import { resolveWorkspacePathForTask } from "@/agent/workspace.ts";
import { admitTaskTurnRoute } from "@/api/lib/agent-turn-admission.ts";
import { loadStandingTurnSelection, standingReasoningTier } from "@/api/lib/standing-turn-selection.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskEditor } from "@/api/middleware/require-owner.ts";
import { admittedPayerTeam } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { IdempotencyConflictError } from "@/shared/index.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export interface CommentTurnStartInput {
  /** The sender; must hold edit access to the task. */
  actor: AuthContext;
  taskId: string;
  /** Stable user-message id bound to the queued claim before the envelope is appended. */
  turnId: string;
  /**
   * The sender's paying team for the task (`resolveTurnPayerTeamId`): its model allowlist
   * admission applies, and the turn's message records it as the team the turn is billed to.
   */
  teamId: string | null;
  /** Decides runtime isolation during admission; `null` for a projectless task. */
  projectId: string | null;
  /** The user's ask: the request body's provider, else the task's stored default. */
  requestedProvider: AgentProviderId;
  /** The user message this turn will run, which may open with Fusion tags. */
  prompt: string;
  artifactsRoot: string;
  /** Quota-passed media authority, when the caller authorized one. */
  studioMediaPolicy?: StudioMediaPolicy | undefined;
  /** Test seam; defaults to the real claim. */
  claimSession?: typeof claimAgentSessionForTurn;
}

export interface StartedCommentTurn {
  session: AgentSession;
  /** Held so the caller can release the claim if it fails before the turn is durable. */
  releaseToken: AgentSessionTurnClaimToken;
  /**
   * The admitted route as a message-content fragment, ready to spread into the
   * user message the way `appendUserMessage` does for chat. `MessagePayload`
   * deliberately does not declare the server-only context, so it is carried the
   * same way there: spread, never as a declared literal property.
   */
  messageExecutionContext: { [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: AgentMessageExecutionContext };
  /** The model this turn runs, queued explicitly rather than re-derived by the worker. */
  model: string;
  /**
   * The chat's standing reasoning tier, absent when it never chose one.
   *
   * Queued explicitly for the same reason the model is: the worker reads a tier
   * from nothing but the job payload, so leaving it out silently runs the turn
   * with extended thinking off rather than at the user's choice.
   */
  reasoningEffort?: AgentReasoningEffort;
}

/**
 * Require the sender's edit access, admit the comment turn's route, then claim
 * the session it will run in.
 *
 * Throws `ForbiddenError` before any claim when the sender cannot edit the task,
 * throws before any claim when the route is inadmissible, and
 * `IdempotencyConflictError` when the task is already running a turn.
 */
export async function startCommentAgentTurn(
  pool: PgPool,
  bus: ChatEventBus,
  input: CommentTurnStartInput,
): Promise<StartedCommentTurn> {
  await requireTaskEditor(pool, input.taskId, input.actor);
  const standing = await standingTurnSelection(pool, input.taskId, input.requestedProvider);
  const inheritedModel = standing.model;
  const route = await admitTaskTurnRoute(pool, {
    actorUserId: input.actor.userId,
    teamId: input.teamId,
    projectId: input.projectId,
    requestedProvider: input.requestedProvider,
    requestedModel: inheritedModel,
    // A comment carries no reasoning tier of its own; the chat's selection is
    // the whole request — tier included, which is why the standing one is
    // admitted here rather than left out. Passing it also means admission
    // judges the pair: a tier the catalog no longer lets that model express is
    // refused before anything is claimed, instead of reaching a provider that
    // will quietly discard or override it. An explicit Cursor selection stays
    // bound for the same reason it does in chat — the workspace may already
    // have moved.
    ...(standing.reasoningEffort ? { reasoningEffort: standing.reasoningEffort } : {}),
    bindingLocked: input.requestedProvider === "cursor",
    allowReplayOnlyModel: true,
    prompt: input.prompt,
  });

  const claim = await (input.claimSession ?? claimAgentSessionForTurn)(pool, {
    taskId: input.taskId,
    provider: route.provider,
    cwdPath: await resolveWorkspacePathForTask(pool, input.taskId, input.artifactsRoot),
    artifactsRoot: input.artifactsRoot,
    requestedModel: route.effectiveModel ?? null,
    turnId: input.turnId,
    trialAdmissionUserId: input.actor.userId,
  });
  if (claim.expiredCompactionEvent) {
    try {
      bus.publish(claim.expiredCompactionEvent);
    } catch {
      // Already committed with the provider switch; transcript replay repairs fan-out.
    }
  }
  if (claim.alreadyRunning) {
    throw new IdempotencyConflictError(`agent_busy:${input.taskId}`, claim.session.id);
  }

  const session = claim.session;
  const model = route.effectiveModel ?? session.requested_model ?? DEFAULT_MODEL_BY_PROVIDER[session.provider];
  const executionContext: AgentMessageExecutionContext = {
    provider: route.provider,
    model,
    [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: route.executionRoute.requestedProvider,
    ...(route.executionRoute.requestedModel
      ? { [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]: route.executionRoute.requestedModel }
      : {}),
    [AGENT_MESSAGE_ROUTING_REASON_FIELD]: route.executionRoute.reason,
    [AGENT_MESSAGE_BILLING_IDENTITY_FIELD]: route.billingIdentity,
    // The admitted decision, recorded exactly as `POST /agent/message` records
    // it. Admission returns one for every door; dropping it here left the
    // comment doors writing a row the worker reads as legacy, so the
    // pre-provider revalidation that refuses a stale route was skipped for
    // every comment-originated turn — the one turn-entry path that had no
    // admission at all until #2491, silently back to trusting itself.
    [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: serializeRouteDecision(route.decision),
    // Recorded, not just queued: the NEXT door reads its standing tier off this
    // message. A comment turn that ran at the chat's tier but recorded none
    // would hand the following comment or resume a chat that never chose one,
    // and the tier would be lost one turn later instead of this one.
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    ...(input.studioMediaPolicy ? { studioMediaPolicy: input.studioMediaPolicy } : {}),
    ...admittedPayerTeam(input.teamId),
  };
  return {
    session,
    releaseToken: claim.releaseToken,
    model,
    // The admitted tier: the chat's, or Medium for a free trial whose chat named none.
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    messageExecutionContext: { [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: executionContext },
  };
}

/** What a comment turn inherits from the chat it is sent into. */
interface StandingCommentTurnSelection {
  model?: string;
  reasoningEffort?: AgentReasoningEffort;
}

/**
 * The model and reasoning tier this chat stands on, as the user asked for them.
 *
 * A comment has no picker at all, so the chat's selection IS the whole request:
 * before admission existed, the worker simply ran
 * `agent_sessions.requested_model`. Admission decides the model up front, so it
 * has to be told the same thing — told nothing it resolves the provider's
 * DEFAULT model, and the turn silently runs something other than what the user
 * picked, which is the substitution this boundary exists to prevent.
 *
 * The tier is the same argument and was the half nobody carried. It has no
 * durable fallback anywhere — `agent_sessions` stores no tier and the worker
 * reads one only from the queue payload — so a comment turn that omitted it did
 * not run "the default": it ran with extended thinking off on Sonnet/Haiku and
 * without `model_reasoning_effort` on Codex.
 *
 * The REQUESTED pair on the last user message is the right source, not the
 * session's effective model. Cursor-first routing deliberately keeps
 * `tasks.agent_provider` on the user's native selection while claiming the
 * session as `cursor`, so keying off the session's own provider would drop a
 * custom native model on every routed chat — the same substitution, one hop
 * further along. The session's effective model is the fallback for a transcript
 * written before that pair was durable.
 *
 * Nothing is inherited across a provider the user did not ask for: a stored ask
 * for another provider is skipped, model and tier together, where it would also
 * be refused — correctly — as unsupported for this one.
 */
async function standingTurnSelection(
  pool: PgPool,
  taskId: string,
  requestedProvider: AgentProviderId,
): Promise<StandingCommentTurnSelection> {
  const { rows } = await pool.query<{ id: string; provider: AgentProviderId; requested_model: string | null }>(
    `SELECT s.id, s.provider, s.requested_model
       FROM agent_sessions s
      WHERE s.task_id = $1 AND s.status <> 'archived'
      ORDER BY s.created_at DESC
      LIMIT 1`,
    [taskId],
  );
  const active = rows[0];
  if (!active) return {};

  const context = await loadStandingTurnSelection(pool, active.id);
  const tier = standingReasoningTier(context);
  const inheritedTier = tier ? { reasoningEffort: tier.effort } : {};
  const askedProvider = context?.[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD];
  const askedModel = context?.[AGENT_MESSAGE_REQUESTED_MODEL_FIELD];
  if (askedProvider !== undefined && askedModel !== undefined) {
    return askedProvider === requestedProvider ? { model: askedModel, ...inheritedTier } : {};
  }
  if (active.provider !== requestedProvider) return {};
  return { ...(active.requested_model ? { model: active.requested_model } : {}), ...inheritedTier };
}
