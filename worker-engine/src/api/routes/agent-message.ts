import { guardLegacyAgentMessage } from "@/api/middleware/legacy-task-route-guard.ts";
/**
 * POST /agent/message — user posts a chat message to the v2 agent loop.
 *
 * Body: { task_id: UUID, content: string, provider?: "claude" | "codex" | "opencode" }
 * Response: 202 { sessionId, messageId, queued }, plus `held: "billing"` when the
 * task's first message was saved because the account cannot run it yet.
 *
 * Pipeline:
 *   1. Resolve or create the per-task `agent_sessions` row.
 *   2. Persist the user message to `agent_messages` (role=user, type=message).
 *   3. Enqueue an agent-worker job referencing the session.
 *   4. Return 202 — the worker streams envelopes over SSE.
 *
 * New turns are claimed as `queued` before worker pickup. While the session is
 * actually `running`, follow-up messages are appended as later queue jobs. The
 * worker persists those queued follow-ups only when their turn starts so the
 * live stream keeps monotonic seq ordering.
 */

import {
  ARTIFACT_CONTEXT_WIRE_FIELD,
  type ArtifactContext,
  normalizeArtifactContextPath,
} from "@/agent/artifact-context.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { admissionMetrics, type CompactDeps, compactAgentSession } from "@/agent/compaction/compaction-service.ts";
import {
  COMPACTION_SUMMARY_TIMEOUT_MS,
  CONTEXT_COMPACTION_OUTCOME_LOG,
  CompactionFinalizeError,
  CompactionSummaryTimeoutError,
  cancelDeferredCompaction,
  claimManualCompaction,
  finalizeCompactionBoundary,
  ManualCompactionClaimLostError,
  releaseManualCompaction,
  renewManualCompactionClaim,
  runWithCompactionSummaryTimeout,
  scheduleDeferredCompaction,
} from "@/agent/compaction/compaction-store.ts";
import { DEFAULT_COMPACT_SUMMARY_MODEL, summarizeTranscript } from "@/agent/compaction/summarize-transcript.ts";
import type { AgentExecutionProfile } from "@/agent/execution-profile.ts";
import { isValidAgentModelId } from "@/agent/message-execution-context.ts";
import { isValidPromptAttachmentInsertAt } from "@/agent/prompt-attachments.ts";
import { STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE } from "@/agent/provider-auth/studio-provider-billing.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { type AgentSessionStore, resetAgentSessionToMessage } from "@/agent/session.ts";
import { TASK_HOLD_REASON_BILLING } from "@/agent/task-billing-hold.ts";
import {
  VIDEO_SELECTION_NODE_TYPES,
  type VideoSelectionContext,
  type VideoSelectionNodeType,
} from "@/agent/video-selection-context.ts";
import type { AgentMessageAttachmentInput } from "@/api/lib/agent-message-attachments.ts";
import {
  type AgentMessageMentionHook,
  type AgentMessageTitleHook,
  notifyUserMessageMentions,
} from "@/api/lib/agent-message-effects.ts";
import {
  type AgentMessageBody,
  type AgentMessageQueue,
  type SubmitAgentTurnDeps,
  type SubmitAgentTurnResult,
  submitAgentTurnCore,
} from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { optionalIdempotencyKey } from "@/api/middleware/idempotency.ts";
import { requireAgentSessionEditor, requireAgentSessionOwnerOrAdmin } from "@/api/middleware/require-owner.ts";
import {
  AGENT_PROVIDER_SWITCH_IN_FLIGHT_CODE,
  AGENT_PROVIDER_SWITCH_IN_FLIGHT_MESSAGE,
} from "@/api/routes/agent-message-admission.ts";
import { parseAppIds } from "@/api/routes/agent-message-apps.ts";
import { parseAgentMessageSkillSelection } from "@/api/routes/agent-message-skills.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentProviderId,
  type AgentSessionStatus,
  type MessageAuthorPayload,
} from "@/shared/types/events.ts";
import {
  type ManualCompactionAdmission,
  type ManualCompactionPolicy,
  ManualCompactionRateLimitError,
  ManualCompactionStudioProviderUnavailableError,
  studioBillingCompactionError,
} from "./agent-compact-policy.ts";

const compactLog = createLogger("context-compaction");

export type { AgentMessageMentionHook, AgentMessageTitleHook } from "@/api/lib/agent-message-effects.ts";
export type { AgentMessageBody, AgentMessageQueue } from "@/api/lib/agent-turn-submit-inputs.ts";
export {
  PROVIDER_AUTH_STUDIO_RETRY_ATTEMPT_MESSAGE_OPTION,
  PROVIDER_AUTH_STUDIO_RETRY_SELECTION_OPTION,
  PROVIDER_AUTH_STUDIO_RETRY_SOURCE_MESSAGE_OPTION,
} from "@/api/lib/agent-turn-submit-inputs.ts";

export { AGENT_PROVIDER_SWITCH_IN_FLIGHT_CODE, AGENT_PROVIDER_SWITCH_IN_FLIGHT_MESSAGE };

const MAX_AGENT_MESSAGE_CHARS = 1_000_000;
const MAX_PROMPT_ATTACHMENTS = 40;

// Exported for unit tests — the input-validation rules are pure and run before
// any DB access, so they are covered directly without a database (PR #464).
export function validate(body: unknown): AgentMessageBody {
  if (!body || typeof body !== "object") {
    throw new ValidationError("body must be a JSON object");
  }
  const b = body as Record<string, unknown>;
  if (Object.hasOwn(b, "author")) {
    throw new ValidationError("author is server-controlled", { author: "must not be provided" });
  }
  const taskId = typeof b.task_id === "string" ? b.task_id : b.taskId;
  if (typeof taskId !== "string" || !isValidUUID(taskId)) {
    throw new ValidationError("task_id must be a valid UUID", { task_id: "must be a valid UUID" });
  }
  if (typeof b.content !== "string") {
    throw new ValidationError("content must be a string", { content: "must be a string" });
  }
  if (b.content.length > MAX_AGENT_MESSAGE_CHARS) {
    throw new ValidationError(`content is too long (max ${MAX_AGENT_MESSAGE_CHARS} chars)`, {
      content: `max ${MAX_AGENT_MESSAGE_CHARS} chars`,
    });
  }
  if (
    b.provider !== undefined &&
    b.provider !== "claude" &&
    b.provider !== "codex" &&
    b.provider !== "opencode" &&
    b.provider !== "cursor"
  ) {
    throw new ValidationError("provider must be claude, codex, opencode, or cursor", {
      provider: "must be claude, codex, opencode, or cursor",
    });
  }
  const model = b.model;
  if (model !== undefined && !isValidAgentModelId(model)) {
    throw new ValidationError("model must be a valid model id", { model: "must be a valid model id" });
  }
  const rawImageModel = b.image_model ?? b.imageModel;
  if (rawImageModel !== undefined && !isValidAgentModelId(rawImageModel)) {
    throw new ValidationError("image_model must be a valid model id", { image_model: "must be a valid model id" });
  }
  const rawVideoModel = b.video_model ?? b.videoModel;
  if (rawVideoModel !== undefined && !isValidAgentModelId(rawVideoModel)) {
    throw new ValidationError("video_model must be a valid model id", { video_model: "must be a valid model id" });
  }
  const rawReasoningEffort = b.reasoning_effort ?? b.reasoningEffort;
  if (
    rawReasoningEffort !== undefined &&
    rawReasoningEffort !== "low" &&
    rawReasoningEffort !== "medium" &&
    rawReasoningEffort !== "high" &&
    rawReasoningEffort !== "xhigh"
  ) {
    throw new ValidationError("reasoning_effort must be low, medium, high, or xhigh", {
      reasoning_effort: "must be low, medium, high, or xhigh",
    });
  }
  const rawAuthSource = b.auth_source ?? b.authSource;
  if (rawAuthSource !== undefined && rawAuthSource !== "studio") {
    throw new ValidationError("auth_source must be studio when provided", {
      auth_source: "must be studio",
    });
  }
  const { skillIds, skillPlacements } = parseAgentMessageSkillSelection(b, b.content.length);
  const appIds = parseAppIds(b.app_ids ?? b.appIds);
  const rawAttachments = b.attachments ?? [];
  if (!Array.isArray(rawAttachments)) {
    throw new ValidationError("attachments must be an array", { attachments: "must be an array" });
  }
  if (rawAttachments.length > MAX_PROMPT_ATTACHMENTS) {
    throw new ValidationError(`too many attachments (max ${MAX_PROMPT_ATTACHMENTS})`, {
      attachments: `max ${MAX_PROMPT_ATTACHMENTS}`,
    });
  }
  const attachments: AgentMessageAttachmentInput[] = [];
  for (const rawAttachment of rawAttachments) {
    if (!rawAttachment || typeof rawAttachment !== "object") {
      throw new ValidationError("attachments must contain objects", { attachments: "must contain objects" });
    }
    const attachment = rawAttachment as Record<string, unknown>;
    if (attachment.type !== "image" && attachment.type !== "file") {
      throw new ValidationError("attachment type must be file or image", {
        attachments: "unsupported attachment type",
      });
    }
    const fileId = typeof attachment.file_id === "string" ? attachment.file_id : attachment.fileId;
    if (typeof fileId !== "string" || !isValidUUID(fileId)) {
      throw new ValidationError("attachment file_id must be a valid UUID", { attachments: "invalid file_id" });
    }
    const rawMask = attachment.mask;
    let mask: { fileId: string } | undefined;
    if (rawMask !== undefined) {
      if (attachment.type !== "image") {
        throw new ValidationError("attachment mask is only supported for images", {
          attachments: "mask only supported for images",
        });
      }
      if (!rawMask || typeof rawMask !== "object") {
        throw new ValidationError("attachment mask must be an object", { attachments: "invalid mask" });
      }
      const maskRecord = rawMask as Record<string, unknown>;
      const maskFileId = typeof maskRecord.file_id === "string" ? maskRecord.file_id : maskRecord.fileId;
      if (typeof maskFileId !== "string" || !isValidUUID(maskFileId)) {
        throw new ValidationError("attachment mask file_id must be a valid UUID", {
          attachments: "invalid mask file_id",
        });
      }
      mask = { fileId: maskFileId };
    }
    const hasInsertAt = Object.hasOwn(attachment, "insert_at") || Object.hasOwn(attachment, "insertAt");
    const rawInsertAt = Object.hasOwn(attachment, "insert_at") ? attachment.insert_at : attachment.insertAt;
    if (hasInsertAt && !isValidPromptAttachmentInsertAt(b.content, rawInsertAt)) {
      throw new ValidationError("attachment insert_at must be within message content on a Unicode boundary", {
        attachments: "insert_at out of range or splits a Unicode character",
      });
    }
    attachments.push({
      type: attachment.type,
      fileId,
      ...(mask ? { mask } : {}),
      ...(hasInsertAt ? { insertAt: rawInsertAt as number } : {}),
    });
  }
  const retryOfMessageId = b.retry_of_message_id ?? b.retryOfMessageId;
  if (retryOfMessageId !== undefined && (typeof retryOfMessageId !== "string" || !isValidUUID(retryOfMessageId))) {
    throw new ValidationError("retry_of_message_id must be a valid UUID", {
      retry_of_message_id: "must be a valid UUID",
    });
  }
  if (b.content.trim().length === 0 && attachments.length === 0 && retryOfMessageId === undefined) {
    throw new ValidationError("content or attachments are required", {
      content: "content or attachments are required",
    });
  }
  const videoContext = validateVideoContext(b.video_context ?? b.videoContext);
  const artifactContext = validateArtifactContext(b[ARTIFACT_CONTEXT_WIRE_FIELD] ?? b.artifactContext);
  return {
    taskId,
    content: b.content,
    provider: b.provider as AgentProviderId | undefined,
    model: model as string | undefined,
    imageModel: rawImageModel as string | undefined,
    videoModel: rawVideoModel as string | undefined,
    reasoningEffort: rawReasoningEffort as AgentReasoningEffort | undefined,
    authSourceOverride: rawAuthSource as "studio" | undefined,
    skillIds,
    skillPlacements,
    appIds,
    attachments,
    ...(videoContext ? { videoContext } : {}),
    ...(artifactContext ? { artifactContext } : {}),
    ...(typeof retryOfMessageId === "string" ? { retryOfMessageId } : {}),
  };
}

function validateArtifactContext(raw: unknown): ArtifactContext | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("artifact_context must be an object", {
      artifact_context: "must be an object",
    });
  }
  const context = raw as Record<string, unknown>;
  const bundleRoot = normalizeArtifactContextPath(context.bundle_root ?? context.bundleRoot, {
    allowEmpty: true,
  });
  const activeFile = normalizeArtifactContextPath(context.active_file ?? context.activeFile, {
    allowEmpty: false,
  });
  if (bundleRoot === null) {
    throw new ValidationError("artifact_context bundle_root must be a safe relative path or empty", {
      artifact_context: "bundle_root must be a safe relative path or empty",
    });
  }
  if (activeFile === null) {
    throw new ValidationError("artifact_context active_file must be a safe relative path", {
      artifact_context: "active_file must be a safe relative path",
    });
  }
  if (bundleRoot && !activeFile.startsWith(`${bundleRoot}/`)) {
    throw new ValidationError("artifact_context active_file must be inside bundle_root", {
      artifact_context: "active_file must be inside bundle_root",
    });
  }
  return { bundleRoot, activeFile };
}

function validateVideoContext(raw: unknown): VideoSelectionContext | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("video_context must be an object", { video_context: "must be an object" });
  }
  const context = raw as Record<string, unknown>;
  const videoProjectId =
    typeof context.video_project_id === "string" ? context.video_project_id : context.videoProjectId;
  if (typeof videoProjectId !== "string" || !isValidUUID(videoProjectId)) {
    throw new ValidationError("video_context video_project_id must be a valid UUID", {
      video_context: "video_project_id must be a valid UUID",
    });
  }
  const nodeId = typeof context.node_id === "string" ? context.node_id : context.nodeId;
  if (nodeId !== undefined && (typeof nodeId !== "string" || !isValidUUID(nodeId))) {
    throw new ValidationError("video_context node_id must be a valid UUID", {
      video_context: "node_id must be a valid UUID",
    });
  }
  const assetId = typeof context.asset_id === "string" ? context.asset_id : context.assetId;
  if (assetId !== undefined && (typeof assetId !== "string" || !isValidUUID(assetId))) {
    throw new ValidationError("video_context asset_id must be a valid UUID", {
      video_context: "asset_id must be a valid UUID",
    });
  }
  const nodeType = typeof context.node_type === "string" ? context.node_type : context.nodeType;
  if (nodeType !== undefined && !(VIDEO_SELECTION_NODE_TYPES as readonly unknown[]).includes(nodeType)) {
    throw new ValidationError(`video_context node_type must be one of: ${VIDEO_SELECTION_NODE_TYPES.join(", ")}`, {
      video_context: `node_type must be one of: ${VIDEO_SELECTION_NODE_TYPES.join(", ")}`,
    });
  }
  if (nodeType !== undefined && nodeId === undefined) {
    throw new ValidationError("video_context node_type requires node_id", {
      video_context: "node_type requires node_id",
    });
  }
  const graphRevision = context.graph_revision ?? context.graphRevision;
  if (
    graphRevision !== undefined &&
    (typeof graphRevision !== "number" || !Number.isInteger(graphRevision) || graphRevision < 0)
  ) {
    throw new ValidationError("video_context graph_revision must be a non-negative integer", {
      video_context: "graph_revision must be a non-negative integer",
    });
  }
  return {
    videoProjectId,
    ...(graphRevision !== undefined ? { graphRevision } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(nodeType !== undefined ? { nodeType: nodeType as VideoSelectionNodeType } : {}),
    ...(assetId !== undefined ? { assetId } : {}),
  };
}

export function authorFromContext(ctx: AuthContext): MessageAuthorPayload {
  return {
    id: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    avatarUrl: ctx.avatarUrl ?? null,
  };
}

export function agentTurnResultResponse(result: SubmitAgentTurnResult): Response {
  switch (result.kind) {
    case "accepted":
    case "replay":
      return jsonResponse(
        {
          sessionId: result.sessionId,
          messageId: result.messageId,
          queued: result.queued,
          ...(result.freshAttempt === undefined ? {} : { freshAttempt: result.freshAttempt }),
        },
        202,
      );
    case "held":
      // Accepted and saved, but no turn runs: the task waits for a plan (`agent/task-billing-hold.ts`).
      return jsonResponse(
        { sessionId: result.sessionId, messageId: result.messageId, queued: false, held: TASK_HOLD_REASON_BILLING },
        202,
      );
    case "busy":
    case "quota":
    case "forbidden":
    case "not_found":
    case "validation":
    case "conflict":
    case "rejected":
      throw result.error;
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

export function createAgentMessageHandler(
  pool: PgPool,
  store: AgentSessionStore,
  queue: AgentMessageQueue,
  bus: ChatEventBus,
  options: {
    artifactsRoot?: string;
    onUserMessage?: AgentMessageTitleHook;
    onUserMessageMentions?: AgentMessageMentionHook;
    billingService?: BillingService;
    executionProfile?: AgentExecutionProfile;
  } = {},
) {
  const { onUserMessageMentions, ...submitOptions } = options;
  // Both Studio message routes save a first message the account cannot run yet.
  // Both Studio message routes are Agent turn starts, so they may start a free trial.
  const deps: SubmitAgentTurnDeps = {
    pool,
    store,
    queue,
    bus,
    ...submitOptions,
    allowBillingHold: true,
    startsTrial: true,
  };
  return async function handleAgentMessage(req: Request, ctx: AuthContext): Promise<Response> {
    const body = validate(await readJsonBody<unknown>(req));
    await guardLegacyAgentMessage(pool, body.taskId, ctx);
    const result = await submitAgentTurnCore(deps, {
      ...body,
      ctx,
      idempotencyKey: optionalIdempotencyKey(req),
      author: authorFromContext(ctx),
    });
    // A new message (run now, queued behind a running turn, or saved on billing
    // hold) carries fresh mentions. A replay or a retry re-sends handled text.
    const newlySaved = result.kind === "accepted" || (result.kind === "held" && !result.replay);
    if (newlySaved && body.retryOfMessageId === undefined && body.authSourceOverride === undefined) {
      notifyUserMessageMentions(onUserMessageMentions, {
        taskId: body.taskId,
        messageId: result.messageId,
        authorUserId: ctx.userId,
        text: body.content,
      });
    }
    return agentTurnResultResponse(result);
  };
}

export function createAgentMessageResetHandler(pool: PgPool) {
  return async function handleAgentMessageReset(req: Request, ctx: AuthContext): Promise<Response> {
    const parsed = parseMessageResetPath(new URL(req.url).pathname);
    if (!parsed) {
      throw new ValidationError("session_id and message_id must be valid UUIDs");
    }

    await requireAgentSessionOwnerOrAdmin(pool, parsed.sessionId, ctx);
    const envelopes = await resetAgentSessionToMessage(pool, parsed.sessionId, parsed.messageId);
    return jsonResponse({
      session_id: parsed.sessionId,
      reset_to_message_id: parsed.messageId,
      status: "idle",
      envelopes,
    });
  };
}

/** Statuses where a turn is in flight — compaction must not race a live stream. */
const ACTIVE_SESSION_STATUSES = new Set<AgentSessionStatus>([
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
]);

export const MAX_COMPACT_BODY_BYTES = 32 * 1024;
export const MAX_COMPACT_INSTRUCTIONS_LENGTH = 4_000;
export const MANUAL_COMPACTION_ERROR_CODES = {
  NOT_COMPACTABLE: "SESSION_NOT_COMPACTABLE",
  TIMEOUT: "COMPACTION_TIMEOUT",
  CLAIM_LOST: "COMPACTION_CLAIM_LOST",
  FAILED: "COMPACTION_FAILED",
} as const;
export const DEFERRED_COMPACTION_ERROR_CODES = {
  NOT_SCHEDULABLE: "COMPACTION_NOT_SCHEDULABLE",
  REQUEST_SUPERSEDED: "COMPACTION_REQUEST_SUPERSEDED",
} as const;
export const COMPACT_REQUEST_ACTIONS = {
  immediate: "immediate",
  schedule: "schedule",
  cancel: "cancel",
} as const;
const COMPACTION_REQUEST_ID_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

function isCanonicalCompactionRequestId(value: string): boolean {
  const match = COMPACTION_REQUEST_ID_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = Number(match[7]?.slice(0, 3));
  if (year < 1) return false;
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(hour, minute, second, millis);
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day &&
    parsed.getUTCHours() === hour &&
    parsed.getUTCMinutes() === minute &&
    parsed.getUTCSeconds() === second &&
    parsed.getUTCMilliseconds() === millis
  );
}

export type CompactRequestBody =
  | { action: "immediate"; customInstructions?: string }
  | { action: "schedule" }
  | { action: "cancel"; requestId: string };

export function validateCompactBody(raw: unknown): CompactRequestBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Compact request body must be a JSON object");
  }
  if (Object.keys(raw).some((key) => key !== "action" && key !== "instructions" && key !== "request_id")) {
    throw new ValidationError("Compact request body contains unknown fields");
  }

  const record = raw as Record<string, unknown>;
  const action = record.action ?? COMPACT_REQUEST_ACTIONS.immediate;
  if (
    action !== COMPACT_REQUEST_ACTIONS.immediate &&
    action !== COMPACT_REQUEST_ACTIONS.schedule &&
    action !== COMPACT_REQUEST_ACTIONS.cancel
  ) {
    throw new ValidationError("action must be immediate, schedule, or cancel");
  }
  const instructions = record.instructions;
  const requestId = record.request_id;
  if (action === COMPACT_REQUEST_ACTIONS.schedule) {
    if (instructions !== undefined || requestId !== undefined) {
      throw new ValidationError("schedule accepts no instructions or request_id");
    }
    return { action };
  }
  if (action === COMPACT_REQUEST_ACTIONS.cancel) {
    if (instructions !== undefined) {
      throw new ValidationError("cancel accepts no instructions");
    }
    if (typeof requestId !== "string" || !isCanonicalCompactionRequestId(requestId)) {
      throw new ValidationError("cancel request_id must be an opaque UTC microsecond timestamp");
    }
    return { action, requestId };
  }
  if (requestId !== undefined) {
    throw new ValidationError("immediate compaction accepts no request_id");
  }
  if (instructions === undefined) return { action };
  if (typeof instructions !== "string") {
    throw new ValidationError("instructions must be a string");
  }
  if (instructions.length > MAX_COMPACT_INSTRUCTIONS_LENGTH) {
    throw new ValidationError(`instructions must be at most ${MAX_COMPACT_INSTRUCTIONS_LENGTH} characters`);
  }
  return instructions.length > 0 ? { action, customInstructions: instructions } : { action };
}

/**
 * POST /agent/sessions/:id/compact — manual conversation compaction (the
 * Claude-Code /compact analog). Summarizes the transcript, writes a
 * compact_boundary message, and resets the provider session so the next turn
 * resumes from the recap. Rejected (409) while a turn is running — nulling the
 * provider session or inserting a boundary mid-stream would race seq allocation.
 */
export function createAgentCompactHandler(
  pool: PgPool,
  store: AgentSessionStore,
  bus: ChatEventBus,
  options: {
    summaryModel?: string;
    summarize?: CompactDeps["summarize"];
    summaryTimeoutMs?: number;
    logger?: Pick<Logger, "info">;
    policy?: ManualCompactionPolicy;
  } = {},
) {
  return async function handleAgentCompact(req: Request, ctx: AuthContext): Promise<Response> {
    const sessionId = parseCompactPath(new URL(req.url).pathname);
    if (!sessionId) {
      throw new ValidationError("session_id must be a valid UUID");
    }
    await requireAgentSessionEditor(pool, sessionId, ctx);

    const compactRequest = validateCompactBody(await readJsonBody<unknown>(req, { maxBytes: MAX_COMPACT_BODY_BYTES }));

    const session = await store.getById(sessionId);
    if (!session) {
      throw new NotFoundError("Session", sessionId);
    }
    if (compactRequest.action === COMPACT_REQUEST_ACTIONS.cancel) {
      const outcome = await cancelDeferredCompaction(pool, sessionId, compactRequest.requestId);
      return jsonResponse({
        session_id: sessionId,
        cancelled: outcome === "cancelled",
        request_id: compactRequest.requestId,
        reason: outcome === "lost_claim" ? DEFERRED_COMPACTION_ERROR_CODES.REQUEST_SUPERSEDED : null,
      });
    }
    if (compactRequest.action === COMPACT_REQUEST_ACTIONS.schedule) {
      // Exercise the canonical compaction eligibility logic without calling a
      // provider or finalizer. `summary_unavailable` proves the summarizer seam
      // was reachable; `not_enough_messages` remains a non-mutating typed no-op.
      const preflight = await compactAgentSession(
        {
          loadMessages: (id) => store.loadMessages(id),
          summarize: async () => null,
          finalizeBoundary: async () => {
            throw new Error("deferred compaction preflight must not finalize");
          },
        },
        sessionId,
        "auto",
      );
      if (preflight.outcome === "noop" && preflight.reason !== "summary_unavailable") {
        return jsonResponse({
          session_id: sessionId,
          scheduled: false,
          request_id: null,
          reason: preflight.reason,
        });
      }
      const scheduled = await scheduleDeferredCompaction(pool, sessionId);
      if (scheduled.outcome === "not_schedulable") {
        throw new WorkerError(
          "Deferred compaction is available only while session work is in progress",
          DEFERRED_COMPACTION_ERROR_CODES.NOT_SCHEDULABLE,
          409,
        );
      }
      return jsonResponse(
        {
          session_id: sessionId,
          scheduled: true,
          request_id: scheduled.requestId,
          coalesced: scheduled.coalesced,
          reason: null,
        },
        202,
      );
    }
    const { customInstructions } = compactRequest;
    if (session.status !== "idle") {
      if (ACTIVE_SESSION_STATUSES.has(session.status)) {
        throw new WorkerError("Cannot compact while session work is in progress", "SESSION_BUSY", 409);
      }
      throw new WorkerError(
        "This session state cannot be compacted",
        MANUAL_COMPACTION_ERROR_CODES.NOT_COMPACTABLE,
        409,
      );
    }

    const claim = await claimManualCompaction(pool, sessionId);
    if (claim.outcome === "conflict") {
      const current = await store.getById(sessionId);
      if (current && ACTIVE_SESSION_STATUSES.has(current.status)) {
        throw new WorkerError("Cannot compact while session work is in progress", "SESSION_BUSY", 409);
      }
      throw new WorkerError(
        "This session state cannot be compacted",
        MANUAL_COMPACTION_ERROR_CODES.NOT_COMPACTABLE,
        409,
      );
    }

    const startedAt = performance.now();
    let outcome: "committed" | "noop" | "failed" | "lost_claim" = "failed";
    let reason: string | null = null;
    const logger = options.logger ?? compactLog;
    const summarize = options.summarize ?? summarizeTranscript;
    let response: Response | undefined;
    let operationError: unknown;
    let hasOperationError = false;
    let shouldReleaseClaim = true;
    let admissionTelemetry: Record<string, number> = {};
    let admission: ManualCompactionAdmission | undefined;

    try {
      const result = await compactAgentSession(
        {
          loadMessages: (id) => store.loadMessages(id),
          finalizeBoundary: (draft) =>
            finalizeCompactionBoundary(pool, { ...draft, trigger: "manual", claimToken: claim.claimToken }),
          summarize: async (transcript, summarizeOptions) => {
            if (options.policy) {
              const task = await pool.query<{ team_id: string | null; project_id: string | null }>(
                `SELECT team_id, project_id FROM tasks WHERE id = $1`,
                [session.task_id],
              );
              const taskRow = task.rows[0];
              if (!taskRow) throw new NotFoundError("Task", session.task_id);
              const payerTeamId = await resolveTurnPayerTeamId(
                pool,
                { taskId: session.task_id, teamId: taskRow.team_id },
                ctx.userId,
              );
              admission = await options.policy.authorize({
                userId: ctx.userId,
                teamId: payerTeamId ?? ctx.teamId,
                projectId: taskRow.project_id,
                sessionId,
              });
            }
            const summary = await runWithCompactionSummaryTimeout(
              (abortSignal) => summarize(transcript, { ...summarizeOptions, abortSignal }),
              options.summaryTimeoutMs ?? COMPACTION_SUMMARY_TIMEOUT_MS,
            );
            if (!summary) return null;
            if ((await renewManualCompactionClaim(pool, sessionId, claim.claimToken)) !== "renewed") {
              throw new ManualCompactionClaimLostError();
            }
            return summary;
          },
          summarizeOptions: {
            ...(options.summaryModel ? { model: options.summaryModel } : {}),
            ...(customInstructions ? { customInstructions } : {}),
          },
        },
        sessionId,
        "manual",
      );

      if (result.outcome === "lost_claim") {
        shouldReleaseClaim = false;
        outcome = "lost_claim";
        reason = "claim_lost";
        throw new ManualCompactionClaimLostError();
      }
      if (result.outcome === "committed") {
        shouldReleaseClaim = false;
        outcome = "committed";
        try {
          bus.publish(result.boundary);
        } catch {
          // The database fact is already committed. Replay is the durable
          // fallback; a live fan-out failure must not rewrite committed truth.
          reason = "publish_failed";
        }
      }
      if (result.outcome === "noop") {
        outcome = "noop";
        reason = result.reason;
        admissionTelemetry = admissionMetrics(result);
      }
      response = jsonResponse({
        session_id: sessionId,
        compacted: result.compacted,
        reason,
        through_seq: result.outcome === "committed" ? result.throughSeq : null,
      });
    } catch (err: unknown) {
      if (err instanceof CompactionSummaryTimeoutError) {
        reason = "summary_timeout";
        operationError = new WorkerError(
          "Context compaction timed out. Try again.",
          MANUAL_COMPACTION_ERROR_CODES.TIMEOUT,
          504,
        );
      } else if (err instanceof ManualCompactionClaimLostError) {
        outcome = "lost_claim";
        reason = "claim_lost";
        operationError = new WorkerError(
          "Context compaction was superseded. Try again.",
          MANUAL_COMPACTION_ERROR_CODES.CLAIM_LOST,
          409,
        );
      } else {
        const studioBilling = studioBillingCompactionError(err, {
          sessionId,
          model: options.summaryModel ?? DEFAULT_COMPACT_SUMMARY_MODEL,
        });
        reason = studioBilling
          ? STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE
          : err instanceof CompactionFinalizeError
            ? err.reason
            : "error";
        operationError = studioBilling ?? err;
        // Nothing was spent, so "Try again" must reach the provider again
        // rather than this attempt's cooldown.
        if (studioBilling) await admission?.release();
      }
      hasOperationError = true;
    }

    let releaseOutcome: "released" | "lost_claim" | "failed" | "not_needed" = "not_needed";
    if (shouldReleaseClaim) {
      try {
        releaseOutcome = await releaseManualCompaction(pool, sessionId, claim.claimToken);
      } catch (releaseError: unknown) {
        releaseOutcome = "failed";
        if (!hasOperationError) {
          outcome = "failed";
          reason = "release_failed";
          operationError = releaseError;
          hasOperationError = true;
        }
      }

      if (releaseOutcome === "lost_claim") {
        outcome = "lost_claim";
        reason ??= "claim_lost";
        if (!hasOperationError) {
          operationError = new WorkerError(
            "Context compaction was superseded. Try again.",
            MANUAL_COMPACTION_ERROR_CODES.CLAIM_LOST,
            409,
          );
          hasOperationError = true;
        }
      }
    }

    logger.info(CONTEXT_COMPACTION_OUTCOME_LOG, {
      session_id: sessionId,
      trigger: "manual",
      outcome,
      reason,
      release_outcome: releaseOutcome,
      ...admissionTelemetry,
      duration_ms: Math.round(performance.now() - startedAt),
    });

    if (hasOperationError) {
      if (
        operationError instanceof ManualCompactionRateLimitError ||
        operationError instanceof ManualCompactionStudioProviderUnavailableError
      ) {
        return operationError.toResponse();
      }
      throw operationError;
    }
    if (!response) {
      throw new WorkerError("Context compaction did not produce a response", MANUAL_COMPACTION_ERROR_CODES.FAILED, 500);
    }
    return response;
  };
}

export function parseCompactPath(pathname: string): string | null {
  const match = pathname.match(/^\/agent\/sessions\/([^/]+)\/compact$/i);
  const sessionId = match?.[1];
  return sessionId && isValidUUID(sessionId) ? sessionId : null;
}

export function parseMessageResetPath(pathname: string): { sessionId: string; messageId: string } | null {
  const match = pathname.match(/^\/agent\/sessions\/([^/]+)\/messages\/([^/]+)\/reset$/i);
  const sessionId = match?.[1];
  const messageId = match?.[2];
  if (!sessionId || !messageId || !isValidUUID(sessionId) || !isValidUUID(messageId)) return null;
  return { sessionId, messageId };
}
