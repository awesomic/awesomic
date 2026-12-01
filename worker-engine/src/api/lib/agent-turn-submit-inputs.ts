import type { ArtifactContext } from "@/agent/artifact-context.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { type AgentExecutionProfile, modelForExecutionProfile } from "@/agent/execution-profile.ts";
import {
  AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD,
  AGENT_MESSAGE_BILLING_IDENTITY_FIELD,
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  AGENT_MESSAGE_ROUTE_DECISION_FIELD,
  AGENT_MESSAGE_ROUTING_REASON_FIELD,
  type AgentMessageExecutionContext,
  STUDIO_MEDIA_POLICY_STANDARD,
  type StudioMediaPolicy,
} from "@/agent/message-execution-context.ts";
import type { StoredRouteDecisionV1 } from "@/agent/model-capabilities/persistence.ts";
import { serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { fitSavedRequestToTrial, readTrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import type { PromptSkillBindingSnapshot } from "@/agent/prompt-skill-bindings.ts";
import { resolveNativeTaskMcpRequirements } from "@/agent/providers/cursor/native-task-context.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { isTaskFirstTurn, talentTaskOnHoldConflict } from "@/agent/task-billing-hold.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { VideoSelectionContext, VideoSelectionNodeType } from "@/agent/video-selection-context.ts";
import { resolveWorkspacePathForTask } from "@/agent/workspace.ts";
import type { AgentMessageAttachmentInput } from "@/api/lib/agent-message-attachments.ts";
import { validatePromptAttachments } from "@/api/lib/agent-message-attachments.ts";
import type { AgentMessageTitleHook } from "@/api/lib/agent-message-effects.ts";
import { admitTaskTurnRoute } from "@/api/lib/agent-turn-admission.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { canUserOpenVideoProject } from "@/api/middleware/video-project-access.ts";
import { quotaRefusedError } from "@/api/routes/agent-compact-policy.ts";
import { resolvePromptApps } from "@/api/routes/agent-message-apps.ts";
import type { AgentMessageSkillPlacement } from "@/api/routes/agent-message-skills.ts";
import { promptSkillPayloads, resolvePromptSkills } from "@/api/routes/agent-message-skills.ts";
import type { BillingService, QuotaResult } from "@/billing/billing-service.ts";
import { admittedPayerTeam, resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { PERSONAL_PROVIDER_AUTH_SOURCES } from "@/integrations/provider-subscription-contract.ts";
import { assertHumanMatchEnabled } from "@/marketplace/human-match-flag.ts";
import { IMPERSONATION_REFUSAL } from "@/marketplace/human-task-request.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE } from "@/runtime/agent-filesystem-policy.ts";
import {
  ConflictError,
  ForbiddenError,
  type IdempotencyConflictError,
  type NotFoundError,
  ValidationError,
  WorkerError,
} from "@/shared/index.ts";
import type { BriefMessageWire } from "@/shared/types/brief-plan.ts";
import type {
  AgentPostPayload,
  AgentProviderId,
  MessageAuthorPayload,
  PromptAppPayload,
  PromptSkillPayload,
} from "@/shared/types/events.ts";

export interface AgentMessageBody {
  taskId: string;
  content: string;
  provider?: AgentProviderId;
  model?: string;
  imageModel?: string;
  videoModel?: string;
  reasoningEffort?: AgentReasoningEffort;
  /** One-shot explicit retry override; personal selection is server-derived only. */
  authSourceOverride?: "studio";
  skillIds: string[];
  skillPlacements: AgentMessageSkillPlacement[];
  /** Installed MCP apps picked from the `/` menu; absent on a replayed retry. */
  appIds?: string[];
  attachments: AgentMessageAttachmentInput[];
  /** Video Studio selection the user had open when sending (project + node + take). */
  videoContext?: VideoSelectionContext;
  /** Artifact bundle/file the user had open when sending. */
  artifactContext?: ArtifactContext;
  /**
   * The structured brief the brief planner composed (AWE-242). Server-side
   * only: the client body validator never sets it, so a client cannot forge
   * a brief on a normal message.
   */
  brief?: BriefMessageWire;
  /** Persisted user-message id whose request context should be replayed. */
  retryOfMessageId?: string;
}

/**
 * Brief messages Studio funds per Talent task. A brief runs for any team member
 * whatever their Agent plan, and its usage never counts toward an Agent
 * allowance (migration 432), so this cap is what bounds Studio's spend on it.
 */
export const HUMAN_BRIEFING_MAX_TURNS = 10;

const HUMAN_BRIEFING_LIMIT_MESSAGE = `This Talent brief has reached its ${HUMAN_BRIEFING_MAX_TURNS}-message limit. Review and approve the brief to continue.`;

/**
 * Reserves one of the task's funded brief messages, or refuses once they are all
 * taken. One conditional UPDATE on the brief row, so concurrent sends and
 * messages queued behind a running turn (written only at worker pickup) can
 * never pass the cap together. Called once every other admission has passed; a
 * send that then fails before it runs gives the slot back
 * (`releaseHumanBriefingMessage`), so the cap counts accepted messages, not attempts.
 */
export async function reserveHumanBriefingMessage(pool: PgPool, taskId: string): Promise<void> {
  const reserved = await pool.query(
    `UPDATE marketplace_human_briefs
        SET briefing_messages_admitted = briefing_messages_admitted + 1
      WHERE task_id = $1 AND briefing_messages_admitted < $2
      RETURNING briefing_messages_admitted`,
    [taskId, HUMAN_BRIEFING_MAX_TURNS],
  );
  if (reserved.rows.length === 0) throw new ConflictError(HUMAN_BRIEFING_LIMIT_MESSAGE);
}

/** Gives back the slot a send reserved and then failed to use (it never reached the queue). */
export async function releaseHumanBriefingMessage(pool: PgPool, taskId: string): Promise<void> {
  await pool.query(
    `UPDATE marketplace_human_briefs
        SET briefing_messages_admitted = briefing_messages_admitted - 1
      WHERE task_id = $1 AND briefing_messages_admitted > 0`,
    [taskId],
  );
}

export async function assertHumanBriefingAdmission(
  pool: PgPool,
  ctx: AuthContext,
  body: AgentMessageBody,
): Promise<void> {
  if (!ctx.teamId) throw new ForbiddenError("Talent tasks are unavailable for this account");
  // A brief message is a customer write, refused while impersonating like every other brief action
  // (create, form, rename, Approve, Retry). It must be: a matching-first brief's first message sends
  // its Marketplace task from the brief's seat in the same request.
  if (ctx.impersonatedByUserId) throw new ForbiddenError(IMPERSONATION_REFUSAL);
  await assertHumanMatchEnabled(pool, ctx.teamId);
  if (body.provider !== undefined && body.provider !== "claude") {
    throw new ValidationError("The talent brief runs on Claude only");
  }
  const briefState = await pool.query<{
    state: string;
    remote_task_id: string | null;
    briefing_messages_admitted: number;
    client_held: boolean;
  }>(
    `SELECT b.state, b.remote_task_id, b.briefing_messages_admitted,
            t.status = 'on_hold' AND t.hold_reason IS NULL AS client_held
       FROM marketplace_human_briefs b JOIN tasks t ON t.id = b.task_id AND ${legacyTaskKindSql("t")}
      WHERE b.task_id = $1`,
    [body.taskId],
  );
  const current = briefState.rows[0];
  if (!current) throw new ConflictError("This Talent task has no brief to continue");
  // A draft its client put on hold takes no message (`marketplace/draft-brief.ts`). A hold that
  // lands after this read is refused under the task lock by whichever comes next: the turn claim
  // (`lockAgentSessionWorkspaceAuthority`) or the save for a plan (`holdTaskForBilling`). Either
  // way the brief is untouched: only a committed turn claim reopens it (`claimHumanBriefForTurn`).
  if (current.client_held) throw talentTaskOnHoldConflict();
  if (
    current &&
    (current.remote_task_id !== null ||
      ["approved", "submitting", "matching", "matched", "on_hold"].includes(current.state))
  ) {
    throw new ConflictError("This talent brief is no longer accepting messages");
  }
  // A refused send leaves a ready brief approvable. The reservation itself
  // (`reserveHumanBriefingMessage`) is the bound.
  if (current.briefing_messages_admitted >= HUMAN_BRIEFING_MAX_TURNS) {
    throw new ConflictError(HUMAN_BRIEFING_LIMIT_MESSAGE);
  }
}

export interface AgentMessageQueue {
  enqueueAgentTurn(input: {
    sessionId: string;
    taskId: string;
    messageId: string;
    queuedUserMessage?: string;
    queuedUserAuthor?: MessageAuthorPayload;
    /** Server-owned lineage for a queued project-chat delivery. */
    projectChatDeliveryDepth?: number;
    /** Origin of a project-chat post queued behind a busy chat's turn; the worker writes its note. */
    queuedAgentPost?: AgentPostPayload;
    queuedUserSkills?: PromptSkillPayload[];
    queuedUserApps?: PromptAppPayload[];
    queuedUserSkillBindings?: PromptSkillBindingSnapshot[];
    queuedUserAttachments?: PromptAttachment[];
    queuedVideoContext?: VideoSelectionContext;
    queuedArtifactContext?: ArtifactContext;
    acceptedAtStopGeneration?: number;
    studioMediaPolicy?: StudioMediaPolicy;
    requestedProvider?: AgentProviderId;
    requestedModel?: string;
    routingReason?: string;
    routeDecision?: StoredRouteDecisionV1;
    /** The team a follow-up queued behind a running turn was admitted against (`AgentTurnJobPayload`). */
    payerTeamId?: string;
    model?: string;
    imageModel?: string;
    videoModel?: string;
    reasoningEffort?: AgentReasoningEffort;
    instantReadCandidate?: boolean;
    authSourceOverride?: "studio";
    legacyRunId?: string;
    /** User who started this turn; billing actor. */
    actorUserId?: string;
    /** Correlates a turn fired by the scheduler back to its execution row for cost write-back. */
    scheduledRunExecutionId?: string;
    /** Effective provider selected for scheduled execution provenance. */
    scheduledRunExecutionProvider?: AgentProviderId;
  }): Promise<void>;
  findAcceptedAgentTurn?(input: { taskId: string; messageId: string }): Promise<{
    sessionId: string;
    messageId: string;
    queued: true;
  } | null>;
  findQueuedAgentTurn?(messageId: string): Promise<{
    taskId: string;
    sessionId: string;
    messageId: string;
    createdAt: Date;
  } | null>;
}

export const PROVIDER_AUTH_STUDIO_RETRY_SELECTION_OPTION = "provider_auth_studio_retry_selection_id";
export const PROVIDER_AUTH_STUDIO_RETRY_SOURCE_MESSAGE_OPTION = "provider_auth_studio_retry_source_message_id";
export const PROVIDER_AUTH_STUDIO_RETRY_ATTEMPT_MESSAGE_OPTION = "provider_auth_studio_retry_attempt_message_id";
const STUDIO_RETRY_ELIGIBLE_ERROR_CODES = [
  "auth_expired",
  "provider_limit",
  "org_access_disabled",
  "account_in_use",
  "selection_stale",
  "decrypt_failed",
  "materialize_failed",
] as const;

export interface StudioRetryClaim {
  selectionId: string;
  sourceMessageId: string;
  attemptMessageId: string;
  previousSelectionId: string | null;
  previousSourceMessageId: string | null;
  previousAttemptMessageId: string | null;
  newlyClaimed: boolean;
}

export async function claimStudioRetryAfterPersonalFailure(
  pool: PgPool,
  input: {
    sessionId: string;
    provider: AgentProviderId;
    sourceMessageId: string | null;
    attemptMessageId: string;
  },
): Promise<StudioRetryClaim> {
  const result = await pool.query<{
    selection_id: string;
    source_message_id: string;
    attempt_message_id: string;
    previous_selection_id: string | null;
    previous_source_message_id: string | null;
    previous_attempt_message_id: string | null;
    newly_claimed: boolean;
  }>(
    `WITH latest_personal_selection AS MATERIALIZED (
       SELECT selection.id,
              selection.message_id,
              selection.provider,
              root.seq AS root_seq
         FROM provider_auth_selections selection
         JOIN agent_messages root
           ON root.id = selection.message_id
          AND root.session_id = selection.agent_session_id
          AND root.role = 'user'
          AND root.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
        WHERE selection.agent_session_id = $1
          AND selection.auth_source = ANY($9::text[])
        ORDER BY root.seq DESC
        LIMIT 1
     ),
     latest_personal_failure AS MATERIALIZED (
       SELECT am.seq,
              am.parent_id,
              am.content->>'provider' AS provider,
              am.content->>'error_code' AS error_code
         FROM agent_messages am
        WHERE am.session_id = $1
          AND am.message_type = 'lifecycle'
          AND am.content->>'status' = 'error'
          AND am.content->>'auth_source' = ANY($9::text[])
          AND am.content->>'event' IS NULL
        ORDER BY am.seq DESC
        LIMIT 1
     ),
     retry_candidate AS MATERIALIZED (
       SELECT selection.id,
              selection.message_id::text AS source_message_id,
              session.provider_options->>$4 AS previous_selection_id,
              session.provider_options->>$6 AS previous_source_message_id,
              session.provider_options->>$7 AS previous_attempt_message_id
         FROM latest_personal_selection selection
         JOIN latest_personal_failure failure
           ON failure.provider = selection.provider
          AND failure.parent_id = selection.message_id
          AND failure.seq > selection.root_seq
         JOIN agent_sessions session ON session.id = $1
        WHERE failure.provider = $2
          AND failure.error_code = ANY($3::text[])
          AND ($5::uuid IS NULL OR selection.message_id = $5::uuid)
     ),
     claimed AS (
       UPDATE agent_sessions session
          SET provider_options = COALESCE(session.provider_options, '{}'::jsonb)
            || jsonb_build_object(
              $4, candidate.id::text,
              $6, candidate.source_message_id,
              $7, $8::text
            )
         FROM retry_candidate candidate
        WHERE session.id = $1
          AND COALESCE(session.provider_options->>$4, '') <> candidate.id::text
        RETURNING candidate.id::text AS selection_id,
                  candidate.source_message_id,
                  $8::text AS attempt_message_id,
                  candidate.previous_selection_id,
                  candidate.previous_source_message_id,
                  candidate.previous_attempt_message_id,
                  TRUE AS newly_claimed
     )
     SELECT selection_id,
            source_message_id,
            attempt_message_id,
            previous_selection_id,
            previous_source_message_id,
            previous_attempt_message_id,
            newly_claimed
       FROM claimed
     UNION ALL
     SELECT candidate.id::text AS selection_id,
            candidate.source_message_id,
            $8::text AS attempt_message_id,
            session.provider_options->>$4 AS previous_selection_id,
            session.provider_options->>$6 AS previous_source_message_id,
            session.provider_options->>$7 AS previous_attempt_message_id,
            FALSE AS newly_claimed
       FROM retry_candidate candidate
       JOIN agent_sessions session ON session.id = $1
      WHERE session.provider_options->>$4 = candidate.id::text
        AND session.provider_options->>$6 = candidate.source_message_id
        AND session.provider_options->>$7 = $8::text
     LIMIT 1`,
    [
      input.sessionId,
      input.provider,
      [...STUDIO_RETRY_ELIGIBLE_ERROR_CODES],
      PROVIDER_AUTH_STUDIO_RETRY_SELECTION_OPTION,
      input.sourceMessageId,
      PROVIDER_AUTH_STUDIO_RETRY_SOURCE_MESSAGE_OPTION,
      PROVIDER_AUTH_STUDIO_RETRY_ATTEMPT_MESSAGE_OPTION,
      input.attemptMessageId,
      [...PERSONAL_PROVIDER_AUTH_SOURCES],
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new ValidationError("Studio retry requires the latest failed personal turn.", {
      auth_source: "no eligible failed personal turn",
    });
  }
  return {
    selectionId: row.selection_id,
    sourceMessageId: row.source_message_id,
    attemptMessageId: row.attempt_message_id,
    previousSelectionId: row.previous_selection_id,
    previousSourceMessageId: row.previous_source_message_id,
    previousAttemptMessageId: row.previous_attempt_message_id,
    newlyClaimed: row.newly_claimed,
  };
}

export async function rollbackStudioRetryClaim(
  pool: PgPool,
  sessionId: string,
  claim: StudioRetryClaim,
): Promise<void> {
  if (!claim.newlyClaimed) return;
  await pool.query(
    `UPDATE agent_sessions
        SET provider_options =
          (
            (
              COALESCE(provider_options, '{}'::jsonb) - $2 - $4 - $5
            )
            || CASE WHEN $8::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object($2, $8::text) END
            || CASE WHEN $9::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object($4, $9::text) END
            || CASE WHEN $10::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object($5, $10::text) END
          )
      WHERE id = $1
        AND provider_options->>$2 = $3
        AND provider_options->>$4 = $6
        AND provider_options->>$5 = $7`,
    [
      sessionId,
      PROVIDER_AUTH_STUDIO_RETRY_SELECTION_OPTION,
      claim.selectionId,
      PROVIDER_AUTH_STUDIO_RETRY_SOURCE_MESSAGE_OPTION,
      PROVIDER_AUTH_STUDIO_RETRY_ATTEMPT_MESSAGE_OPTION,
      claim.sourceMessageId,
      claim.attemptMessageId,
      claim.previousSelectionId,
      claim.previousSourceMessageId,
      claim.previousAttemptMessageId,
    ],
  );
}

export async function resolveVideoContextInTeam(
  pool: PgPool,
  input: { videoContext: VideoSelectionContext | undefined; teamId: string | null; actorUserId: string },
): Promise<VideoSelectionContext | undefined> {
  if (!input.videoContext) return undefined;
  if (!input.teamId) {
    throw new ValidationError("video_context can only be used in team chats", {
      video_context: "task has no team",
    });
  }
  const project = await pool.query<{ team_id: string; graph_revision: string | number }>(
    `SELECT team_id, graph_revision FROM video_projects WHERE id = $1`,
    [input.videoContext.videoProjectId],
  );
  const projectRow = project.rows[0];
  const projectTeamId = projectRow?.team_id;
  // For a member whose group sees only their own work, a teammate's video project is as absent as one outside the team.
  if (
    !projectTeamId ||
    projectTeamId !== input.teamId ||
    !(await canUserOpenVideoProject(pool, input.videoContext.videoProjectId, input.actorUserId))
  ) {
    throw new ValidationError("video_context project must exist in this task's team", {
      video_context: "video project not found in team",
    });
  }
  const currentRevision = Number(projectRow.graph_revision);
  if (input.videoContext.graphRevision !== undefined && input.videoContext.graphRevision > currentRevision) {
    throw new ValidationError("video_context graph_revision is ahead of the current video graph", {
      video_context: "graph_revision is ahead of current graph",
    });
  }

  let selectedNode: { node_type: VideoSelectionNodeType; config: unknown } | undefined;
  if (input.videoContext.nodeId) {
    const node = await pool.query<{ node_type: VideoSelectionNodeType; config: unknown }>(
      `SELECT node_type, config
         FROM video_graph_nodes
        WHERE id = $1 AND video_project_id = $2`,
      [input.videoContext.nodeId, input.videoContext.videoProjectId],
    );
    selectedNode = node.rows[0];
    if (!selectedNode) {
      throw new ValidationError("video_context node must belong to the selected video project", {
        video_context: "node not found in video project",
      });
    }
    if (input.videoContext.nodeType && input.videoContext.nodeType !== selectedNode.node_type) {
      throw new ValidationError("video_context node_type does not match the selected node", {
        video_context: "node_type mismatch",
      });
    }
  }

  if (input.videoContext.assetId) {
    const asset = await pool.query<{ node_id: string | null }>(
      `SELECT node_id
         FROM video_assets
        WHERE id = $1 AND video_project_id = $2`,
      [input.videoContext.assetId, input.videoContext.videoProjectId],
    );
    const selectedAsset = asset.rows[0];
    if (!selectedAsset) {
      throw new ValidationError("video_context asset must belong to the selected video project", {
        video_context: "asset not found in video project",
      });
    }
    if (input.videoContext.nodeId && selectedNode) {
      const config = jsonObject(selectedNode.config);
      const configuredAssetId = config.assetId ?? config.asset_id;
      const clipIds = config.clipAssetIds ?? config.clip_asset_ids;
      const related =
        selectedAsset.node_id === input.videoContext.nodeId ||
        configuredAssetId === input.videoContext.assetId ||
        (Array.isArray(clipIds) && clipIds.includes(input.videoContext.assetId));
      if (!related) {
        throw new ValidationError("video_context asset is not related to the selected node", {
          video_context: "asset is not related to node",
        });
      }
    }
  }

  return {
    ...input.videoContext,
    graphRevision: input.videoContext.graphRevision ?? currentRevision,
    ...(selectedNode && !input.videoContext.nodeType ? { nodeType: selectedNode.node_type } : {}),
  };
}

function jsonObject(raw: unknown): Record<string, unknown> {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export async function resolveAgentTurnInputs(input: {
  deps: SubmitAgentTurnDeps;
  operationPool: PgPool;
  quotaClient?: NonNullable<Parameters<BillingService["checkQuota"]>[2]>;
  task: {
    team_id: string | null;
    project_id: string | null;
    agent_provider: AgentProviderId;
    created_by: string | null;
    /** A task assigned to a teammate (`POST /teammate-tasks`) is never billing-held by its creator. */
    assigned_to: string | null;
  };
  body: AgentMessageFullInput;
  turnInput: AgentMessageBody;
  cursorOperationalFallback: boolean;
  inheritedRequestedIdentity: { provider: AgentProviderId; model?: string } | null;
  executionProfile: AgentExecutionProfile;
  /**
   * Start task only: the saved message predates the trial this call may start, so
   * it is fitted to the trial (`fitSavedRequestToTrial`) instead of refused.
   */
  fitSavedMessageToTrial?: boolean;
}): Promise<{
  /**
   * Set instead of a quota refusal when `deps.allowBillingHold` is on and this is the
   * task's first turn: the caller saves the message and holds the task, and runs nothing.
   */
  billingHold: QuotaResult | null;
  /**
   * True when this call started the person's free trial (the row is written, after
   * every non-billing admission passed). Later model-limit admission reads it.
   */
  startsTrial: boolean;
  studioMediaPolicy: StudioMediaPolicy | undefined;
  promptSkills: Awaited<ReturnType<typeof resolvePromptSkills>>;
  promptApps: Awaited<ReturnType<typeof resolvePromptApps>>;
  requestedProvider: AgentProviderId;
  provider: AgentProviderId;
  effectiveModel: string | undefined;
  executionRoute: Awaited<ReturnType<typeof admitTaskTurnRoute>>["executionRoute"];
  decision: Awaited<ReturnType<typeof admitTaskTurnRoute>>["decision"];
  skillPayloads: PromptSkillPayload[];
  validatedVideoContext: VideoSelectionContext | undefined;
  cwdPath: string;
  executionContext: AgentMessageExecutionContext;
  /** The tier the turn runs at: the request's, or Medium filled for a free trial that named none. */
  reasoningEffort: AgentReasoningEffort | undefined;
}> {
  const { deps, operationPool, task, body, turnInput } = input;
  let studioMediaPolicy: StudioMediaPolicy | undefined;
  let billingHold: QuotaResult | null = null;
  // The sender's paying team: a client writing in a talent's chat pays with their own team,
  // under their own team's spend controls (quota and model policy).
  const chatPayerTeamId = await resolveTurnPayerTeamId(
    operationPool,
    { taskId: body.taskId, teamId: task.team_id },
    body.ctx.userId,
  );
  const payerTeamId = chatPayerTeamId ?? body.ctx.teamId;
  // Any refusal of a task's first turn holds it (no plan, or the budget is spent):
  // the person keeps what they wrote and starts it once the account can run.
  // Only the task's creator holds their own task, so a teammate without a plan
  // cannot park someone else's. A task assigned to a teammate is theirs to work, so
  // the creator's refused send never holds it. A retry is never a first send, and
  // every later turn keeps the refusal.
  const refuseQuota = async (quota: QuotaResult): Promise<void> => {
    const holdable =
      deps.allowBillingHold === true &&
      task.created_by === body.ctx.userId &&
      task.assigned_to === null &&
      body.retryOfMessageId === undefined &&
      body.authSourceOverride === undefined &&
      (await isTaskFirstTurn(operationPool, body.taskId));
    if (!holdable) throw quotaRefusedError(quota);
    billingHold = quota;
  };
  // Only a Studio Agent turn start (a message, or Start task on a held task) may
  // start a free trial: Connect leaves `startsTrial` off, and a human briefing is
  // not an Agent turn.
  const mayStartTrial = deps.startsTrial === true && input.executionProfile !== "human_briefing";
  // True when this call starts the person's trial. The gate only asks here; the
  // trial row is written after every non-billing admission below has passed.
  let startsTrial = false;
  // A Talent brief is Studio's to pay (migration 432): no Agent plan, quota or
  // trial of the sender's decides it, so it is never refused or held for one.
  // Its bound is the per-task cap (`reserveHumanBriefingMessage`).
  if (deps.billingService) {
    if (input.executionProfile !== "human_briefing") {
      const trialIntent: { taskId: string; defer: true; wouldStart?: boolean } | undefined = mayStartTrial
        ? { taskId: body.taskId, defer: true }
        : undefined;
      const quota = await deps.billingService.checkQuota(body.ctx.userId, payerTeamId, input.quotaClient, {
        admitsTurn: { taskId: body.taskId },
        ...(trialIntent ? { startsTrial: trialIntent } : {}),
      });
      startsTrial = trialIntent?.wouldStart === true;
      if (!quota.allowed && !startsTrial) await refuseQuota(quota);
    }
    // A brief keeps Studio's standard media policy, as before; only its quota is skipped.
    studioMediaPolicy = STUDIO_MEDIA_POLICY_STANDARD;
  }
  const promptSkills = await resolvePromptSkills(operationPool, {
    skillIds: turnInput.skillIds,
    skillPlacements: turnInput.skillPlacements,
    ...(turnInput.retryOfMessageId ? { frozenMessageId: turnInput.retryOfMessageId } : {}),
    teamId: task.team_id,
    projectId: task.project_id,
    userId: body.ctx.userId,
  });
  const promptApps = await resolvePromptApps(operationPool, {
    appIds: turnInput.appIds ?? [],
    taskId: body.taskId,
    teamId: task.team_id,
    userId: body.ctx.userId,
  });
  // Read after the quota check, which may just have started the trial. The
  // verdict that this turn starts it is the policy's own source on that turn:
  // the trial row is written below, after every admission passed.
  const requestedModel = modelForExecutionProfile(input.executionProfile, turnInput.model);
  const fitted = fitSavedRequestToTrial(
    input.fitSavedMessageToTrial ? await readTrialModelPolicy(operationPool, body.ctx.userId, startsTrial) : null,
    {
      provider:
        input.executionProfile === "human_briefing"
          ? "claude"
          : (turnInput.provider ?? task.agent_provider ?? "claude"),
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(turnInput.reasoningEffort ? { reasoningEffort: turnInput.reasoningEffort } : {}),
    },
  );
  const requestedProvider = fitted.provider;
  const route = await admitTaskTurnRoute(operationPool, {
    actorUserId: body.ctx.userId,
    teamId: payerTeamId,
    projectId: task.project_id,
    requestedProvider,
    requestedModel: fitted.model,
    reasoningEffort: fitted.reasoningEffort,
    bindingLocked:
      body.retryOfMessageId !== undefined || body.authSourceOverride === "studio" || requestedProvider === "cursor",
    allowReplayOnlyModel: body.retryOfMessageId !== undefined,
    cursorOperationalFallback: input.cursorOperationalFallback,
    ...(body.authSourceOverride ? { authSourceOverride: body.authSourceOverride } : {}),
    nativeMcpRequirements: resolveNativeTaskMcpRequirements(turnInput, promptSkills),
    // A human briefing never dispatches Fusion (`loop.ts`).
    prompt: input.executionProfile === "human_briefing" ? null : turnInput.content,
    // This turn starts the trial: it is bound by the trial's policy even
    // though the trial row does not exist yet.
    ...(startsTrial ? { startsTrial: true } : {}),
  });
  const skillPayloads = promptSkillPayloads(promptSkills, turnInput.skillPlacements);
  await validatePromptAttachments(operationPool, {
    attachments: turnInput.attachments,
    projectId: task.project_id,
    actorUserId: body.ctx.userId,
  });
  if (route.provider === "cursor" && turnInput.attachments.some((attachment) => attachment.type === "image")) {
    throw new WorkerError(
      "Cursor cannot take image attachments yet. Send this message without the image, or switch to another model.",
      AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
      503,
    );
  }
  const validatedVideoContext = await resolveVideoContextInTeam(operationPool, {
    videoContext: turnInput.videoContext,
    // Only the sender's paying team's video projects: a talent reaches their own team's,
    // a client writing in the talent's chat their own team's, never the other's.
    teamId: chatPayerTeamId,
    actorUserId: body.ctx.userId,
  });
  const cwdPath = await resolveWorkspacePathForTask(operationPool, body.taskId, deps.artifactsRoot);

  if (startsTrial && deps.billingService) {
    // Every admission above passed: write the trial row now, under the per-user
    // lock. A race (another request started it first, or the person is no longer
    // eligible) falls back to the no-plan behaviour: hold on a first turn, else 402.
    const final = await deps.billingService.checkQuota(body.ctx.userId, payerTeamId, input.quotaClient, {
      admitsTurn: { taskId: body.taskId },
      startsTrial: { taskId: body.taskId },
    });
    if (!final.allowed) {
      await refuseQuota(final);
      startsTrial = false;
    }
  }
  const inheritedIdentity = fitted.refitted ? null : input.inheritedRequestedIdentity;
  const requestedIdentity = inheritedIdentity ?? {
    provider: route.executionRoute.requestedProvider,
    ...(route.executionRoute.requestedModel ? { model: route.executionRoute.requestedModel } : {}),
  };
  const executionContext = {
    provider: route.provider,
    [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: requestedIdentity.provider,
    ...(requestedIdentity.model ? { [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]: requestedIdentity.model } : {}),
    [AGENT_MESSAGE_ROUTING_REASON_FIELD]: route.executionRoute.reason,
    [AGENT_MESSAGE_BILLING_IDENTITY_FIELD]: route.billingIdentity,
    [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: serializeRouteDecision(route.decision),
    [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: false,
    ...(route.effectiveModel ? { model: route.effectiveModel } : {}),
    ...(turnInput.imageModel ? { imageModel: turnInput.imageModel } : {}),
    ...(turnInput.videoModel ? { videoModel: turnInput.videoModel } : {}),
    // The admitted tier: a free trial's omitted one is recorded as the Medium it runs at.
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    ...(studioMediaPolicy ? { studioMediaPolicy } : {}),
    // The team this turn was admitted against, so the usage settled after it lands there too.
    ...admittedPayerTeam(chatPayerTeamId),
  };
  return {
    billingHold,
    startsTrial,
    studioMediaPolicy,
    promptSkills,
    promptApps,
    requestedProvider,
    provider: route.provider,
    effectiveModel: route.effectiveModel,
    executionRoute: route.executionRoute,
    decision: route.decision,
    skillPayloads,
    validatedVideoContext,
    cwdPath,
    executionContext,
    reasoningEffort: route.reasoningEffort,
  };
}

export interface SubmitAgentTurnDeps {
  pool: PgPool;
  store: AgentSessionStore;
  queue: AgentMessageQueue;
  bus: ChatEventBus;
  billingService?: BillingService;
  onUserMessage?: AgentMessageTitleHook;
  artifactsRoot?: string;
  executionProfile?: AgentExecutionProfile;
  /**
   * The Studio message routes only: a first message the account cannot run is saved
   * and the task goes on billing hold instead of being refused. Connect leaves it off.
   */
  allowBillingHold?: boolean;
  /**
   * The Studio message routes and Start task only: an Agent turn start that may
   * start the person's free trial. Connect and every other caller leave it off.
   */
  startsTrial?: boolean;
  /**
   * The brief planner's build only: this turn must be the task's first one.
   *
   * The check is taken here, inside the admission that the turn claim reads,
   * because a check made before it is a race: another device may send the
   * task's message between the check and the claim, and then the brief would
   * be an unexpected follow-up.
   */
  requireFirstTurn?: boolean;
}

export type AgentMessageFullInput = AgentMessageBody & {
  ctx: AuthContext;
  idempotencyKey: string | null;
  author: MessageAuthorPayload;
};

export interface SubmitAgentTurnInput {
  ctx: AuthContext;
  taskId: string;
  message: string;
  idempotencyKey: string | null;
  author: MessageAuthorPayload;
  requestedProvider?: AgentProviderId;
  /** A Talent brief turn (`request_talent`, `send_talent_message`); omitted for an ordinary chat. */
  executionProfile?: "human_briefing";
}

interface SubmitAgentTurnResponseFields {
  messageId: string;
  sessionId: string;
  queued: boolean;
  freshAttempt?: boolean;
}

export type SubmitAgentTurnResult =
  | ({ kind: "accepted"; replay: false } & SubmitAgentTurnResponseFields)
  | ({ kind: "replay"; replay: true } & SubmitAgentTurnResponseFields)
  /** The first message was saved and the task put on billing hold; no turn was queued. */
  | { kind: "held"; sessionId: string; messageId: string; replay: boolean }
  | { kind: "busy"; runningSessionId: string; error: IdempotencyConflictError }
  | { kind: "quota"; code: "BILLING_QUOTA_EXCEEDED"; error: WorkerError }
  | { kind: "forbidden"; error: ForbiddenError }
  | { kind: "not_found"; error: NotFoundError }
  | { kind: "validation"; error: ValidationError }
  | { kind: "conflict"; error: ConflictError }
  /**
   * Carries the raw internal error. External callers must map failures by
   * `kind` and must never echo `error.message` to a client.
   */
  | { kind: "rejected"; error: WorkerError };
