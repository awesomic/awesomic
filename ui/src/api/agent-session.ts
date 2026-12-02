/**
 * v2 agent session API — chat-style turn against the persistent SDK session.
 *
 * Maps to backend routes from Phase 1:
 *   POST   /agent/message                            → 202 { sessionId, messageId }
 *   GET    /agent/sessions/:sessionId/events         → SSE (handled by EventSource elsewhere)
 *
 * Naming: backend stores the v2 conversation in `agent_sessions` / `agent_messages`
 * tables, but the URL prefix stays `/agent/*` so the UI surface is consistent.
 */

import * as v from "valibot";
import {
  AGENT_REASONING_EFFORTS,
  type AgentModelId,
  type AgentReasoningEffort,
  normalizeAgentModelId,
  reasoningControlFor,
} from "../lib/agent-models";
import { CLOUD_RUNNER_BACKEND_KIND } from "../lib/cloud-runner-kind";
import { IMAGE_MODEL_IDS, type ImageModelId } from "../lib/image-models";
import { currentTrialModelPolicy, trialAgentReasoningEffort } from "../lib/trial-model-policy";
import { VIDEO_MODEL_IDS, type VideoModelId } from "../lib/video-models";
import { BriefMessagePayloadSchema } from "./brief-planner";
import { snakeToCamel } from "./case";
import { ApiError, request } from "./client";
import {
  PERSISTED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES,
  PROVIDER_AUTH_SOURCE_VALUES,
  type PROVIDER_AUTH_SOURCES,
} from "./provider-auth-contract";
import { PERSISTED_PROVIDER_SUBSCRIPTION_ERROR_CODES, PROVIDER_SUBSCRIPTION_PROVIDERS } from "./provider-subscriptions";
import { OptionalTurnResultSchema } from "./turn-result";

// ───────────────────────────── valibot schemas ─────────────────────────────

// "cursor" covers backend-routed models AND cursor-exclusive models (Gemini,
// Grok, GPT-5.4) that users can pick directly. It arrives on the wire in
// agent_session payloads — dropping it breaks /tasks Valibot parse.
export const AgentProviderSchema = v.picklist(["claude", "codex", "opencode", "cursor"]);
export type AgentProvider = v.InferOutput<typeof AgentProviderSchema>;
// A stored session can carry a model retired from the picker (e.g. the prior
// prod default `claude-opus-4-8[1m]`). Parse any string and normalize legacy →
// current so old sessions still load instead of failing schema validation; the
// worker keeps running the stored model. New picks are already current ids.
export const AgentModelIdSchema = v.pipe(
  v.string(),
  v.transform((value: string) => normalizeAgentModelId(value)),
);
export type { AgentModelId, AgentReasoningEffort };
export const AgentReasoningEffortSchema = v.picklist(AGENT_REASONING_EFFORTS);
export const ImageModelIdSchema = v.picklist(IMAGE_MODEL_IDS);
export type { ImageModelId };
export const VideoModelIdSchema = v.picklist(VIDEO_MODEL_IDS);
export type { VideoModelId };

export const AGENT_SESSION_COMPACTING_STATUS = "compacting" as const;
export const AgentSessionStatusSchema = v.picklist([
  "idle",
  // Claimed by the API (double-submit lock) but not yet picked up by the
  // single-concurrency worker — waiting in the queue, NOT executing (P1-5).
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
  "interrupted",
  "error",
  "archived",
]);
export type AgentSessionStatus = v.InferOutput<typeof AgentSessionStatusSchema>;

export const AGENT_EVENT_TYPE_BOOT_NOTE = "boot_note" as const;
export const AGENT_BOOT_NOTE_KIND_INSTANT_READ = "instant_read" as const;

const STANDARD_AGENT_EVENT_TYPES = [
  "lifecycle",
  "message",
  "thinking",
  "tool_use",
  "tool_result",
  "agent_question",
  "agent_answer",
  "file_write",
  "sub_agent",
  "compact_boundary",
  "model_fallback",
  "tool_summary",
  "error",
] as const;
const StandardAgentEventTypeSchema = v.picklist(STANDARD_AGENT_EVENT_TYPES);
export const AgentEventTypeSchema = v.picklist([...STANDARD_AGENT_EVENT_TYPES, AGENT_EVENT_TYPE_BOOT_NOTE]);
export type AgentEventType = v.InferOutput<typeof AgentEventTypeSchema>;

export const AGENT_MESSAGE_DELTA_EVENT = "message.delta" as const;
/** Server heartbeat on the chat stream; mirrors `worker-engine/src/shared/types/events.ts`. */
export const AGENT_SESSION_KEEPALIVE_EVENT = "keepalive" as const;

const AgentMessageDeltaEventSchema = v.object({
  type: v.literal(AGENT_MESSAGE_DELTA_EVENT),
  sessionId: v.string(),
  messageId: v.string(),
  textDelta: v.string(),
});
export type AgentMessageDeltaEvent = v.InferOutput<typeof AgentMessageDeltaEventSchema>;

/**
 * Live-only "the agent is working" side event: the model started thinking, or
 * started a tool, in the turn `turnId` names. Never persisted. Mirrors
 * `worker-engine/src/shared/agent-activity-wire.ts`, whose builder
 * `__tests__/agent-activity-wire.test.ts` runs through this parser.
 */
export const AGENT_ACTIVITY_EVENT = "agent.activity" as const;
export const AGENT_ACTIVITY_PHASE_THINKING = "thinking" as const;
export const AGENT_ACTIVITY_PHASE_TOOL = "tool" as const;

const AgentActivityEventSchema = v.variant("phase", [
  v.object({
    type: v.literal(AGENT_ACTIVITY_EVENT),
    sessionId: v.string(),
    turnId: v.pipe(v.string(), v.minLength(1)),
    phase: v.literal(AGENT_ACTIVITY_PHASE_THINKING),
  }),
  v.object({
    type: v.literal(AGENT_ACTIVITY_EVENT),
    sessionId: v.string(),
    turnId: v.pipe(v.string(), v.minLength(1)),
    phase: v.literal(AGENT_ACTIVITY_PHASE_TOOL),
    toolName: v.pipe(v.string(), v.minLength(1)),
  }),
]);
export type AgentActivityEvent = v.InferOutput<typeof AgentActivityEventSchema>;

const ProviderInitSummarySchema = v.object({
  provider: AgentProviderSchema,
  model: v.optional(v.string()),
  claudeCodeVersion: v.optional(v.string()),
  toolCount: v.number(),
  toolNames: v.array(v.string()),
  mcpServerCount: v.number(),
  mcpServerNames: v.array(v.string()),
});

const TurnTimingPayloadSchema = v.object({
  queueWaitMs: v.optional(v.number()),
  sandboxAcquireMs: v.optional(v.number()),
  workspacePushMs: v.optional(v.number()),
  workspacePushFiles: v.optional(v.number()),
  workspacePushBytes: v.optional(v.number()),
  // Mirrors TurnTimingPayload in worker-engine/src/shared/types/events.ts. This
  // schema strips what it does not name, so a field missing here is dropped
  // before any consumer sees it, however correctly the worker emitted it.
  workspacePushMode: v.optional(v.picklist(["restore", "incremental", "full"])),
  workspacePushCompletion: v.optional(v.picklist(["completed", "incomplete"])),
  workspacePushSkipReason: v.optional(v.nullable(v.string())),
  cliSpawnToFirstEventMs: v.optional(v.number()),
  firstAssistantMs: v.optional(v.number()),
  lastAssistantMs: v.optional(v.number()),
  pullMs: v.optional(v.number()),
  imageOutcomeMs: v.optional(v.number()),
  finalizeMs: v.optional(v.number()),
  renderFitMs: v.optional(v.number()),
  checkpointMs: v.optional(v.number()),
  projectSyncMs: v.optional(v.number()),
  autoPublishMs: v.optional(v.number()),
  fileReadyPublishMs: v.optional(v.number()),
  projectSyncFiles: v.optional(v.number()),
  projectSyncBytes: v.optional(v.number()),
  syncMs: v.optional(v.number()),
});

/**
 * Mirrors `RUNTIME_BACKEND_KINDS` in `worker-engine/src/runtime/runtime-wire.ts`
 * (parity-tested) — the same duplicated-mirror pattern as the enums above.
 */
export { CLOUD_RUNNER_BACKEND_KIND };
export const RUNTIME_BACKEND_KINDS = ["digitalocean", CLOUD_RUNNER_BACKEND_KIND, "vercel", "host"] as const;
export type RuntimeBackendKind = (typeof RUNTIME_BACKEND_KINDS)[number];

/**
 * Why a turn settled `interrupted` when the user did not press Stop. Mirrors
 * `AGENT_INTERRUPT_REASONS` in `worker-engine/src/shared/types/events.ts`
 * (pinned on both sides). Absent means the user's own Stop.
 */
export const AGENT_INTERRUPT_REASON_WORKER_RESTART = "worker_restart" as const;
export const AGENT_INTERRUPT_REASON_PROJECT_VM_SESSION_LIMIT = "project_vm_session_limit" as const;
export const AGENT_INTERRUPT_REASONS = [
  AGENT_INTERRUPT_REASON_WORKER_RESTART,
  AGENT_INTERRUPT_REASON_PROJECT_VM_SESSION_LIMIT,
] as const;
/**
 * A Studio cut this build has no name for: a worker newer than this page wrote
 * it. It is still a cut Studio made (never the person's Stop), so it reads as
 * one in generic words instead of failing the whole row.
 */
export const AGENT_INTERRUPT_REASON_UNKNOWN = "unknown" as const;
export type AgentInterruptReason = (typeof AGENT_INTERRUPT_REASONS)[number] | typeof AGENT_INTERRUPT_REASON_UNKNOWN;
/**
 * Parses a stored interrupt reason or continuation marker. Every known value
 * passes as itself; any other string becomes `AGENT_INTERRUPT_REASON_UNKNOWN`
 * rather than rejecting the row, so a new reason never breaks a page that
 * predates it. That is safe because every reader treats any present reason the
 * same way (Studio cut it, Studio may continue it) and only the words differ.
 * A non-string is still malformed and rejected.
 */
export const AgentInterruptReasonSchema = v.union([
  v.picklist(AGENT_INTERRUPT_REASONS),
  v.pipe(
    v.string(),
    v.transform((): typeof AGENT_INTERRUPT_REASON_UNKNOWN => AGENT_INTERRUPT_REASON_UNKNOWN),
  ),
]);
/**
 * What a not-yet-started turn waits on. Mirrors `AGENT_RUNTIME_PREPARATIONS`
 * in `worker-engine/src/shared/types/events.ts` (pinned on both sides).
 */
export const AGENT_RUNTIME_PREPARATIONS = ["project_computer"] as const;

const LifecyclePayloadSchema = v.object({
  type: v.literal("lifecycle"),
  status: AgentSessionStatusSchema,
  // Reads durable transcript rows, so it must accept retired events too — see
  // RETIRED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES.
  event: v.optional(v.picklist(PERSISTED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES)),
  /** Declared so `v.object` does not strip it; see `AgentInterruptReasonSchema`. */
  interruptReason: v.optional(AgentInterruptReasonSchema),
  /** Declared so `v.object` does not strip it; see `AGENT_RUNTIME_PREPARATIONS`. */
  runtimePreparation: v.optional(v.picklist(AGENT_RUNTIME_PREPARATIONS)),
  /** Present only on a lifecycle envelope that records a settled turn outcome. */
  failureStreak: v.optional(v.picklist(["reset", "continued"])),
  providerInit: v.optional(ProviderInitSummarySchema),
  timing: v.optional(TurnTimingPayloadSchema),
  authSource: v.optional(v.picklist(PROVIDER_AUTH_SOURCE_VALUES)),
  provider: v.optional(v.picklist(PROVIDER_SUBSCRIPTION_PROVIDERS)),
  /** Which runtime the turn actually ran on. Declared so `v.object` does not strip it. */
  runtimeBackend: v.optional(v.picklist(RUNTIME_BACKEND_KINDS)),
  taskVmRecovery: v.optional(
    v.object({
      state: v.picklist(["reconnecting", "reconnected", "failed"]),
      publishedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      syncedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      skippedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      loss: v.picklist(["known", "unknown"]),
      knownLossCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
    }),
  ),
  /** A dropped agent run waiting to resume its session. Declared so `v.object` does not strip it. */
  providerReconnect: v.optional(
    v.object({
      attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
      maxAttempts: v.pipe(v.number(), v.integer(), v.minValue(1)),
      retryAt: v.string(),
      cause: v.optional(v.picklist(["provider_capacity"] as const satisfies readonly AgentTurnFailureCause[])),
    }),
  ),
  errorCode: v.optional(v.picklist(PERSISTED_PROVIDER_SUBSCRIPTION_ERROR_CODES)),
  /**
   * On a terms refusal: the opaque id of the owner's account that needs the
   * updated terms. Only the owner can resolve it to a label (their own account
   * list). Declared so `v.object` does not strip it.
   */
  accountId: v.optional(v.string()),
  /** A free trial stopped this turn: today's allowance ran out. Declared so `v.object` does not strip it. */
  trialStop: v.optional(
    v.object({
      reason: v.literal("trial_daily_used"),
      refillsAt: v.optional(v.string()),
      endsAt: v.optional(v.string()),
    }),
  ),
  usage: v.optional(
    v.object({
      model: v.optional(v.string()),
      inputTokens: v.optional(v.number()),
      outputTokens: v.optional(v.number()),
      cacheReadInputTokens: v.optional(v.number()),
      cacheCreationInputTokens: v.optional(v.number()),
      reasoningTokens: v.optional(v.number()),
      costUsd: v.optional(v.number()),
    }),
  ),
});
export const PromptSkillPayloadSchema = v.object({
  id: v.string(),
  slug: v.string(),
  name: v.string(),
  insertAt: v.optional(v.number()),
});
/** Installed MCP apps the user attached to this turn via the `/` menu. */
export const PromptAppPayloadSchema = v.object({
  installationId: v.string(),
  slug: v.string(),
  displayName: v.string(),
});
const MessageAuthorPayloadSchema = v.union([
  v.strictObject({
    id: v.string(),
    email: v.string(),
    name: v.string(),
    avatarUrl: v.nullable(v.string()),
    // Set when an external agent (Claude Code, Codex, …) sent the message through Studio's MCP endpoint.
    via: v.optional(v.strictObject({ grantId: v.string(), clientLabel: v.string() })),
  }),
  v.strictObject({ detached: v.literal(true) }),
]);
const PromptAttachmentFileSchema = v.object({
  fileId: v.string(),
  name: v.string(),
  mimeType: v.nullable(v.string()),
  workspacePath: v.optional(v.string()),
});
const PersistedAttachmentInsertAtSchema = v.optional(
  v.pipe(
    v.unknown(),
    v.transform((value): number | undefined => (typeof value === "number" ? value : undefined)),
  ),
);
const PromptImageAttachmentSchema = v.object({
  type: v.literal("image"),
  fileId: v.string(),
  name: v.string(),
  mimeType: v.nullable(v.string()),
  workspacePath: v.optional(v.string()),
  insertAt: PersistedAttachmentInsertAtSchema,
  mask: v.optional(PromptAttachmentFileSchema),
});
const PromptFileAttachmentSchema = v.object({
  type: v.literal("file"),
  fileId: v.string(),
  name: v.string(),
  mimeType: v.nullable(v.string()),
  workspacePath: v.optional(v.string()),
  insertAt: PersistedAttachmentInsertAtSchema,
});
export const PromptAttachmentSchema = v.variant("type", [PromptImageAttachmentSchema, PromptFileAttachmentSchema]);
export type PromptImageAttachment = v.InferOutput<typeof PromptImageAttachmentSchema>;
export type PromptFileAttachment = v.InferOutput<typeof PromptFileAttachmentSchema>;
export type PromptAttachment = v.InferOutput<typeof PromptAttachmentSchema>;
const SendMessageVideoContextSchema = v.object({
  videoProjectId: v.string(),
  graphRevision: v.optional(v.number()),
  nodeId: v.optional(v.string()),
  nodeType: v.optional(
    v.picklist(["text_input", "image_input", "image_generation", "video_generation", "clip_sequence"]),
  ),
  assetId: v.optional(v.string()),
});
export const MessageCommentRefSchema = v.object({
  id: v.string(),
  text: v.string(),
  x: v.nullable(v.number()),
  y: v.nullable(v.number()),
  page: v.string(),
  viewport: v.nullable(v.string()),
});
export type MessageCommentRef = v.InferOutput<typeof MessageCommentRefSchema>;

/**
 * What Studio was asked for and what it actually ran, for one turn. Mirrors
 * `AgentMessageRouteProvenance` in `worker-engine/src/shared/types/events.ts`.
 *
 * Present only on a user message whose stored context recorded a request. The
 * server omits it rather than guessing, so absent here means "unknown" — never
 * "same as the effective route".
 */
export const AgentRouteProvenanceSchema = v.object({
  requestedProvider: AgentProviderSchema,
  requestedModel: v.string(),
  effectiveProvider: AgentProviderSchema,
  effectiveModel: v.string(),
  reasoningEffort: v.nullable(v.string()),
  reason: v.nullable(v.string()),
  billingIdentity: v.nullable(v.string()),
});
export type AgentRouteProvenance = v.InferOutput<typeof AgentRouteProvenanceSchema>;

const MessagePayloadSchema = v.object({
  type: v.literal("message"),
  role: v.picklist(["assistant", "user"]),
  text: v.string(),
  route: v.optional(AgentRouteProvenanceSchema),
  messageId: v.optional(v.string()),
  skills: v.optional(v.array(PromptSkillPayloadSchema)),
  apps: v.optional(v.array(PromptAppPayloadSchema)),
  author: v.optional(MessageAuthorPayloadSchema),
  /** Present only on a note another chat's agent posted into this chat (stored shape). */
  agentPost: v.optional(
    v.object({
      sourceTaskId: v.string(),
      sourceTitle: v.string(),
      requestedBy: v.optional(v.object({ name: v.string() })),
    }),
  ),
  /** Present only on an assistant reply that carries Studio's short recap (stored shape). */
  recap: v.optional(v.string()),
  /** Present only on an assistant reply whose turn made something to look at (stored shape). */
  result: OptionalTurnResultSchema,
  /** Present only on the user row that starts a cross-chat delivery turn (stored shape). */
  projectChatDeliveryDepth: v.optional(v.number()),
  /** Present only on the user row Studio wrote to continue a reply it cut off; names the cut. */
  continuation: v.optional(AgentInterruptReasonSchema),
  attachments: v.optional(v.array(PromptAttachmentSchema)),
  /** Only on the first user message of a built brief (AWE-242). */
  brief: v.optional(BriefMessagePayloadSchema),
  comments: v.optional(v.array(MessageCommentRefSchema)),
  videoContext: v.optional(SendMessageVideoContextSchema),
  subagentId: v.optional(v.string()),
  model: v.optional(v.string()),
});
const ThinkingPayloadSchema = v.object({
  type: v.literal("thinking"),
  text: v.string(),
  subagentId: v.optional(v.string()),
});
/** The kinds of personal credential the worker marks (`worker-engine/src/agent/personal-connection-use.ts`). */
const PERSONAL_CONNECTION_KINDS = ["app", "agent_tool", "key", "github"] as const;
const PersonalConnectionSchema = v.object({
  kind: v.picklist(PERSONAL_CONNECTION_KINDS),
  ownerName: v.nullable(v.string()),
});
/** A call that used the turn author's own credential in a chat other people can open (wire: `personal_connection`). */
export type PersonalConnectionMark = v.InferOutput<typeof PersonalConnectionSchema>;
const ToolUsePayloadSchema = v.object({
  type: v.literal("tool_use"),
  toolName: v.string(),
  toolUseId: v.string(),
  input: v.unknown(),
  subagentId: v.optional(v.string()),
  // A mark this client cannot read (a newer kind) drops the mark, never the tool call.
  personalConnection: v.optional(v.fallback(v.nullable(PersonalConnectionSchema), null)),
});

const TodoStatusSchema = v.picklist(["pending", "in_progress", "completed"]);

export const TodoItemSchema = v.object({
  content: v.string(),
  status: TodoStatusSchema,
  activeForm: v.string(),
});
export type TodoItem = v.InferOutput<typeof TodoItemSchema>;

const TodoWriteInputSchema = v.object({
  todos: v.array(TodoItemSchema),
});

export function parseTodoWriteInput(input: unknown): { todos: readonly TodoItem[] } | null {
  const result = v.safeParse(TodoWriteInputSchema, input);
  return result.success ? result.output : null;
}

// claude-agent-sdk 0.3.x retired the `TodoWrite` snapshot tool for the
// accumulate-by-id Task tools. `TaskCreate` opens a task (id assigned by the SDK
// and echoed back in the tool_result string), `TaskUpdate` advances it by id.
const TaskCreateInputSchema = v.object({
  subject: v.string(),
  description: v.optional(v.string()),
  activeForm: v.optional(v.string()),
});
export type TaskCreateInput = v.InferOutput<typeof TaskCreateInputSchema>;

export function parseTaskCreateInput(input: unknown): TaskCreateInput | null {
  const result = v.safeParse(TaskCreateInputSchema, input);
  return result.success ? result.output : null;
}

const TaskUpdateStatusSchema = v.picklist(["pending", "in_progress", "completed", "deleted"]);
const TaskUpdateInputSchema = v.object({
  taskId: v.string(),
  subject: v.optional(v.string()),
  activeForm: v.optional(v.string()),
  status: v.optional(TaskUpdateStatusSchema),
});
export type TaskUpdateInput = v.InferOutput<typeof TaskUpdateInputSchema>;

export function parseTaskUpdateInput(input: unknown): TaskUpdateInput | null {
  const result = v.safeParse(TaskUpdateInputSchema, input);
  return result.success ? result.output : null;
}

const StudioPlanStatusSchema = v.picklist(["pending", "in_progress", "completed", "deleted"]);
const StudioPlanCreateInputSchema = v.object({
  subject: v.string(),
  description: v.optional(v.string()),
  activeForm: v.optional(v.string()),
});
type StudioPlanCreateInput = v.InferOutput<typeof StudioPlanCreateInputSchema>;

export function parseStudioPlanCreateInput(input: unknown): StudioPlanCreateInput | null {
  const result = v.safeParse(StudioPlanCreateInputSchema, input);
  return result.success ? result.output : null;
}

const StudioPlanUpdateInputSchema = v.object({
  taskId: v.string(),
  subject: v.optional(v.string()),
  activeForm: v.optional(v.string()),
  status: v.optional(StudioPlanStatusSchema),
});
type StudioPlanUpdateInput = v.InferOutput<typeof StudioPlanUpdateInputSchema>;

export function parseStudioPlanUpdateInput(input: unknown): StudioPlanUpdateInput | null {
  const result = v.safeParse(StudioPlanUpdateInputSchema, input);
  return result.success ? result.output : null;
}

const StudioPlanDeleteInputSchema = v.object({
  taskId: v.string(),
});
type StudioPlanDeleteInput = v.InferOutput<typeof StudioPlanDeleteInputSchema>;

export function parseStudioPlanDeleteInput(input: unknown): StudioPlanDeleteInput | null {
  const result = v.safeParse(StudioPlanDeleteInputSchema, input);
  return result.success ? result.output : null;
}

const StudioPlanCreateResultSchema = v.object({
  taskId: v.string(),
  subject: v.optional(v.string()),
  activeForm: v.optional(v.string()),
  status: v.optional(StudioPlanStatusSchema),
});
type StudioPlanCreateResult = v.InferOutput<typeof StudioPlanCreateResultSchema>;

export function parseStudioPlanCreateResult(output: unknown): StudioPlanCreateResult | null {
  return parseStudioPlanJsonOutput(StudioPlanCreateResultSchema, output);
}

const StudioPlanUpdateResultSchema = v.object({
  taskId: v.string(),
  status: v.optional(StudioPlanStatusSchema),
  subject: v.optional(v.string()),
  activeForm: v.optional(v.string()),
});
type StudioPlanUpdateResult = v.InferOutput<typeof StudioPlanUpdateResultSchema>;

export function parseStudioPlanUpdateResult(output: unknown): StudioPlanUpdateResult | null {
  return parseStudioPlanJsonOutput(StudioPlanUpdateResultSchema, output);
}

function parseStudioPlanJsonOutput<TSchema extends v.GenericSchema>(
  schema: TSchema,
  output: unknown,
): v.InferOutput<TSchema> | null {
  const direct = v.safeParse(schema, output);
  if (direct.success) return direct.output;
  const text = taskResultText(output);
  if (text === null) return null;
  try {
    // MCP text blocks carry a second JSON boundary inside the already-converted
    // SSE payload, so their keys have not passed through snakeToCamel yet.
    const parsed = snakeToCamel(JSON.parse(text));
    const result = v.safeParse(schema, parsed);
    return result.success ? result.output : null;
  } catch {
    return null;
  }
}

// The TaskCreate tool_result is a human string: "Task #<n> created successfully: <subject>".
// The numeric id is what TaskUpdate.taskId references, so we recover it from the string.
const TASK_CREATE_ID_REGEX = /Task #(\d+)/;

export function parseTaskCreateResultId(output: unknown): string | null {
  const text = taskResultText(output);
  if (text === null) return null;
  const match = TASK_CREATE_ID_REGEX.exec(text);
  return match?.[1] ?? null;
}

function taskResultText(output: unknown): string | null {
  if (typeof output === "string") return output;
  const fromBareArray = taskResultTextFromParts(output);
  if (fromBareArray !== null) return fromBareArray;
  if (output && typeof output === "object") {
    const result = output as { content?: unknown; success?: unknown };
    const fromContent = taskResultTextFromParts(result.content);
    if (fromContent !== null) return fromContent;
    if (result.success && typeof result.success === "object") {
      return taskResultTextFromParts((result.success as { content?: unknown }).content);
    }
  }
  return null;
}

function taskResultTextFromParts(parts: unknown): string | null {
  if (!Array.isArray(parts)) return null;
  const text = parts
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const blockText = (block as { text?: unknown }).text;
      if (typeof blockText === "string") return blockText;
      if (blockText && typeof blockText === "object") {
        const nestedText = (blockText as { text?: unknown }).text;
        if (typeof nestedText === "string") return nestedText;
      }
      return "";
    })
    .join("");
  if (text.length > 0) return text;
  return null;
}

const ToolResultPayloadSchema = v.object({
  type: v.literal("tool_result"),
  toolUseId: v.string(),
  output: v.unknown(),
  isError: v.boolean(),
  subagentId: v.optional(v.string()),
});
export const AgentQuestionOptionSchema = v.object({
  id: v.string(),
  label: v.string(),
  description: v.string(),
  preview: v.optional(v.string()),
});
const AgentQuestionPayloadSchema = v.object({
  type: v.literal("agent_question"),
  questionId: v.string(),
  toolUseId: v.optional(v.string()),
  header: v.string(),
  question: v.string(),
  options: v.array(AgentQuestionOptionSchema),
  multiSelect: v.boolean(),
  allowFreeText: v.boolean(),
  status: v.picklist(["pending", "answered"]),
  selectedOptionIds: v.optional(v.array(v.string())),
  freeText: v.optional(v.nullable(v.string())),
});
const AgentAnswerPayloadSchema = v.object({
  type: v.literal("agent_answer"),
  questionId: v.string(),
  selectedOptionIds: v.array(v.string()),
  selectedOptions: v.array(AgentQuestionOptionSchema),
  freeText: v.optional(v.nullable(v.string())),
  text: v.string(),
});
const FileWritePayloadSchema = v.object({
  type: v.literal("file_write"),
  path: v.string(),
  size: v.number(),
  mimeType: v.string(),
  deletedAt: v.optional(v.nullable(v.string())),
  subagentId: v.optional(v.string()),
});
const SubAgentPayloadSchema = v.object({
  type: v.literal("sub_agent"),
  kind: v.picklist(["started", "completed", "errored"]),
  agentName: v.string(),
  subagentId: v.string(),
  /** Mirrors `SubAgentPayload.failureCause` in worker-engine (parity-tested). */
  failureCause: v.optional(v.string()),
  model: v.optional(v.string()),
  executionProvider: v.optional(AgentProviderSchema),
  executionModel: v.optional(v.string()),
});
const ContextCompactionRequestIdSchema = v.pipe(v.string(), v.nonEmpty());
export const CONTEXT_COMPACTION_ERROR_CODES = ["context_compaction_failed", "context_compaction_expired"] as const;
/**
 * Closed taxonomy for a production agent-turn failure's real cause. Mirrors
 * `AGENT_TURN_FAILURE_CAUSES` in `worker-engine/src/shared/types/events.ts`
 * (parity-tested) — the same duplicated-mirror pattern as
 * `CONTEXT_COMPACTION_ERROR_CODES` above.
 */
export const AGENT_TURN_FAILURE_CAUSES = [
  "workspace_restore_failed",
  "workspace_context_incomplete",
  "provider_replay_refused",
  "sandbox_stream_closed",
  "provider_process_exit",
  "provider_setup_failed",
  "turn_limit_reached",
  "retry_refused_unsafe",
  "post_turn_finalization_failed",
  "route_refused_before_provider",
  "custom_proxy_auth_rejected",
  "provider_capacity",
  "studio_provider_billing_exhausted",
  "studio_provider_circuit_open",
  "sandbox_unavailable",
  "unclassified",
] as const;
export type AgentTurnFailureCause = (typeof AGENT_TURN_FAILURE_CAUSES)[number];
/**
 * Opening of the worker's reviewed `workspace_restore_failed` copy. Mirrors
 * `WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX` in `worker-engine/src/shared/types/events.ts`
 * (parity-tested). Only text with this opening is user-facing.
 */
export const WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX = "This generation could not start";
export const CONTEXT_COMPACTION_ERROR_REASONS = [
  "not_enough_messages",
  "input_exceeds_summary_limit",
  "summary_unavailable",
  "summary_timeout",
  "provider_failure",
  "provider_changed",
  "session_archived",
] as const;
const ContextCompactionErrorCodeSchema = v.picklist(CONTEXT_COMPACTION_ERROR_CODES);
const ContextCompactionErrorReasonSchema = v.picklist(CONTEXT_COMPACTION_ERROR_REASONS);
const AgentErrorPayloadSchema = v.object({
  type: v.literal("error"),
  message: v.string(),
  recoverable: v.boolean(),
  /** Trusted effective route for an adapter-extracted provider message. */
  provider: v.optional(AgentProviderSchema),
  code: v.optional(ContextCompactionErrorCodeSchema),
  requestId: v.optional(ContextCompactionRequestIdSchema),
  reason: v.optional(ContextCompactionErrorReasonSchema),
  turnContinued: v.optional(v.boolean()),
  /** Structured, non-secret real cause. Absent on rows written before this shipped. */
  causeCode: v.optional(v.picklist(AGENT_TURN_FAILURE_CAUSES)),
});
const CompactBoundaryMetricsSchema = v.object({
  /**
   * Context size that crossed the auto-compaction threshold. Without
   * `triggerSource` (rows written before it existed) this is a cumulative usage
   * sum — a spend measure, not a context size.
   */
  triggerTokens: v.optional(v.number()),
  /** `observed` = reported by the provider for its latest request; `transcript_estimate` = estimated from the chat. */
  triggerSource: v.optional(v.picklist(["observed", "transcript_estimate"])),
  thresholdTokens: v.optional(v.number()),
  contextWindowTokens: v.optional(v.number()),
  model: v.optional(v.string()),
});
const CompactBoundaryPayloadSchema = v.object({
  type: v.literal("compact_boundary"),
  summary: v.string(),
  compactedThroughSeq: v.number(),
  trigger: v.picklist(["manual", "auto", "deferred"]),
  requestId: v.optional(ContextCompactionRequestIdSchema),
  /** Server-measured accounting captured at commit time. Absent on legacy rows. */
  metrics: v.optional(CompactBoundaryMetricsSchema),
});
export type CompactBoundaryMetrics = v.InferOutput<typeof CompactBoundaryMetricsSchema>;
const ModelFallbackPayloadSchema = v.object({
  type: v.literal("model_fallback"),
  trigger: v.string(),
  direction: v.picklist(["retry", "revert", "sticky"]),
  originalModel: v.string(),
  fallbackModel: v.string(),
  category: v.optional(v.nullable(v.string())),
  explanation: v.optional(v.nullable(v.string())),
});
const ToolSummaryPayloadSchema = v.object({
  type: v.literal("tool_summary"),
  summary: v.string(),
  precedingToolUseIds: v.array(v.string()),
});

const BootNoteWirePayloadSchema = v.pipe(
  v.strictObject({
    kind: v.literal(AGENT_BOOT_NOTE_KIND_INSTANT_READ),
    text: v.string(),
    turnId: v.string(),
  }),
  v.transform((payload) => ({
    type: AGENT_EVENT_TYPE_BOOT_NOTE,
    ...payload,
  })),
);

const StandardAgentEventPayloadSchema = v.variant("type", [
  LifecyclePayloadSchema,
  MessagePayloadSchema,
  ThinkingPayloadSchema,
  ToolUsePayloadSchema,
  ToolResultPayloadSchema,
  AgentQuestionPayloadSchema,
  AgentAnswerPayloadSchema,
  FileWritePayloadSchema,
  SubAgentPayloadSchema,
  CompactBoundaryPayloadSchema,
  ModelFallbackPayloadSchema,
  ToolSummaryPayloadSchema,
  AgentErrorPayloadSchema,
]);
export const AgentEventPayloadSchema = v.union([StandardAgentEventPayloadSchema, BootNoteWirePayloadSchema]);
export type AgentEventPayload = v.InferOutput<typeof AgentEventPayloadSchema>;
export type ContextCompactionErrorPayload = Extract<AgentEventPayload, { type: "error" }> & {
  code: (typeof CONTEXT_COMPACTION_ERROR_CODES)[number];
  requestId: string;
  reason: (typeof CONTEXT_COMPACTION_ERROR_REASONS)[number];
  turnContinued: boolean;
};

const AgentEventEnvelopeBaseEntries = {
  id: v.string(),
  sessionId: v.string(),
  seq: v.number(),
  role: v.picklist(["user", "assistant", "system", "tool"]),
  parentId: v.nullable(v.string()),
  subagentId: v.nullable(v.string()),
  createdAt: v.string(),
} as const;
const StandardAgentEventEnvelopeSchema = v.object({
  ...AgentEventEnvelopeBaseEntries,
  messageType: StandardAgentEventTypeSchema,
  content: StandardAgentEventPayloadSchema,
});
const BootNoteAgentEventEnvelopeSchema = v.object({
  ...AgentEventEnvelopeBaseEntries,
  messageType: v.literal(AGENT_EVENT_TYPE_BOOT_NOTE),
  content: BootNoteWirePayloadSchema,
});
export const AgentEventEnvelopeSchema = v.union([StandardAgentEventEnvelopeSchema, BootNoteAgentEventEnvelopeSchema]);
export type AgentEventEnvelope = v.InferOutput<typeof AgentEventEnvelopeSchema>;

const SendMessageResponseSchema = v.object({
  sessionId: v.string(),
  messageId: v.string(),
  queued: v.optional(v.boolean(), false),
  freshAttempt: v.optional(v.boolean(), false),
  /** Saved but not run: the account has no plan, so the task waits On hold for Start task. */
  held: v.optional(v.literal("billing")),
});
export type SendMessageResponse = v.InferOutput<typeof SendMessageResponseSchema>;

const SessionSkillSchema = v.object({
  id: v.string(),
  slug: v.string(),
  name: v.string(),
});
export type SessionSkill = v.InferOutput<typeof SessionSkillSchema>;

const TaskSessionResponseSchema = v.object({
  sessionId: v.nullable(v.string()),
  status: v.nullable(AgentSessionStatusSchema),
  provider: v.nullable(AgentProviderSchema),
  model: v.nullable(AgentModelIdSchema),
  /** The effort a chat another chat's agent created starts on; null for every other chat. */
  requestedEffort: v.optional(v.nullable(AgentReasoningEffortSchema), null),
  sessionSkills: v.optional(v.array(SessionSkillSchema), []),
  sessionSpendUsd: v.optional(v.nullable(v.number()), null),
  sessionSandboxComputeSpendUsd: v.optional(v.nullable(v.number()), null),
  compactRequestedAt: v.optional(v.nullable(ContextCompactionRequestIdSchema), null),
  /** The live turn already took a Stop and is only saving its files. */
  stopRequested: v.optional(v.boolean(), false),
  versionCount: v.optional(v.number(), 0),
  versions: v.optional(
    v.array(v.object({ ordinal: v.number(), seq: v.number(), htmlPath: v.nullable(v.string()) })),
    [],
  ),
  contextWindow: v.optional(
    v.nullable(
      v.object({
        latestUsage: v.nullable(
          v.object({
            model: v.nullable(v.string()),
            inputTokens: v.number(),
            outputTokens: v.nullable(v.number()),
            reasoningTokens: v.nullable(v.number()),
            cacheReadInputTokens: v.nullable(v.number()),
          }),
        ),
        latestCompaction: v.nullable(
          v.object({
            seq: v.number(),
            compactedThroughSeq: v.number(),
            trigger: v.picklist(["manual", "auto", "deferred"]),
            requestId: v.nullable(v.string()),
            summary: v.string(),
            metrics: v.nullable(CompactBoundaryMetricsSchema),
            createdAt: v.string(),
          }),
        ),
        /** The provider-measured context of the latest request, recorded after `latestCompaction`; null without one. */
        observedContextTokens: v.optional(v.nullable(v.number()), null),
      }),
    ),
    null,
  ),
  /** Whole-session run-stats counts plus the latest run's window, through `throughSeq`. */
  runCounts: v.optional(
    v.nullable(
      v.object({
        toolCount: v.number(),
        messageCount: v.number(),
        fileCount: v.number(),
        thinkingCount: v.number(),
        throughSeq: v.number(),
        startedAt: v.nullable(v.string()),
        endedAt: v.nullable(v.string()),
      }),
    ),
    null,
  ),
});
export type TaskSessionResponse = v.InferOutput<typeof TaskSessionResponseSchema>;

const CreateCheckpointResponseSchema = v.object({
  checkpointId: v.string(),
});
export type CreateCheckpointResponse = v.InferOutput<typeof CreateCheckpointResponseSchema>;

const RestoreCheckpointResponseSchema = v.object({
  checkpointId: v.string(),
  restoredFromId: v.string(),
});
export type RestoreCheckpointResponse = v.InferOutput<typeof RestoreCheckpointResponseSchema>;

const ResetToMessageResponseSchema = v.object({
  sessionId: v.string(),
  resetToMessageId: v.string(),
  status: AgentSessionStatusSchema,
  envelopes: v.array(AgentEventEnvelopeSchema),
});
export type ResetToMessageResponse = v.InferOutput<typeof ResetToMessageResponseSchema>;

export const COMPACT_SESSION_REASON_VALUES = [
  "not_enough_messages",
  "summary_unavailable",
  "input_exceeds_summary_limit",
  "publish_failed",
] as const;
const CompactSessionReasonSchema = v.picklist(COMPACT_SESSION_REASON_VALUES);
const CompactSessionResponseSchema = v.object({
  sessionId: v.string(),
  compacted: v.boolean(),
  reason: v.nullable(CompactSessionReasonSchema),
  throughSeq: v.nullable(v.number()),
});
export type CompactSessionResponse = v.InferOutput<typeof CompactSessionResponseSchema>;
export type ManualCompactSessionOutcome =
  | { kind: "response"; response: CompactSessionResponse }
  | { kind: "quota_exhausted" }
  | { kind: "cooldown"; retryAfterSeconds: number };

const ManualCompactionQuotaErrorSchema = v.object({ code: v.literal("BILLING_QUOTA_EXCEEDED") });
const ManualCompactionCooldownErrorSchema = v.object({
  code: v.literal("RATE_LIMITED"),
  retry_after_seconds: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const ScheduleSessionCompactionResponseSchema = v.union([
  v.object({
    sessionId: v.string(),
    scheduled: v.literal(true),
    requestId: ContextCompactionRequestIdSchema,
    coalesced: v.boolean(),
    reason: v.null(),
  }),
  v.object({
    sessionId: v.string(),
    scheduled: v.literal(false),
    requestId: v.null(),
    coalesced: v.optional(v.literal(false), false),
    reason: v.picklist(["not_enough_messages", "input_exceeds_summary_limit"]),
  }),
]);
export type ScheduleSessionCompactionResponse = v.InferOutput<typeof ScheduleSessionCompactionResponseSchema>;

const CancelSessionCompactionResponseSchema = v.union([
  v.object({
    sessionId: v.string(),
    cancelled: v.literal(true),
    requestId: ContextCompactionRequestIdSchema,
    reason: v.null(),
  }),
  v.object({
    sessionId: v.string(),
    cancelled: v.literal(false),
    requestId: ContextCompactionRequestIdSchema,
    reason: v.literal("COMPACTION_REQUEST_SUPERSEDED"),
  }),
]);
export type CancelSessionCompactionResponse = v.InferOutput<typeof CancelSessionCompactionResponseSchema>;

const CheckpointSchema = v.object({
  id: v.string(),
  taskId: v.string(),
  sessionId: v.nullable(v.string()),
  parentCheckpointId: v.nullable(v.string()),
  cwdSnapshotPath: v.string(),
  previewPath: v.nullable(v.string()),
  triggeredBy: v.picklist(["user", "agent", "imported"]),
  note: v.nullable(v.string()),
  createdAt: v.string(),
});
export type Checkpoint = v.InferOutput<typeof CheckpointSchema>;

const ListCheckpointsResponseSchema = v.object({
  items: v.array(CheckpointSchema),
});

const AnswerAgentQuestionResponseSchema = v.object({
  questionId: v.string(),
  status: v.literal("answered"),
  selectedOptionIds: v.array(v.string()),
  freeText: v.nullable(v.string()),
  alreadyAnswered: v.boolean(),
  liveResolved: v.boolean(),
  resumeQueued: v.boolean(),
});
export type AnswerAgentQuestionResponse = v.InferOutput<typeof AnswerAgentQuestionResponseSchema>;

/** A question still waiting on the user, from `GET /agent/sessions/:id/questions`. */
const PendingAgentQuestionSchema = v.object({
  id: v.string(),
  sessionId: v.string(),
  header: v.string(),
  question: v.string(),
  options: v.array(AgentQuestionOptionSchema),
  multiSelect: v.boolean(),
  allowFreeText: v.boolean(),
  status: v.literal("pending"),
  askedMessageId: v.nullable(v.string()),
  createdAt: v.string(),
});
const PendingAgentQuestionsResponseSchema = v.object({ items: v.array(PendingAgentQuestionSchema) });
export type PendingAgentQuestion = v.InferOutput<typeof PendingAgentQuestionSchema>;

// ───────────────────────────── API surface ─────────────────────────────

/**
 * Video Studio selection the user has open when sending — the backend persists
 * it on the message and injects it into the agent prompt. `nodeType` mirrors
 * the worker's `VIDEO_SELECTION_NODE_TYPES` (agent/video-selection-context.ts).
 */
export interface SendMessageVideoContext {
  videoProjectId: string;
  /** Revision-pins the graph snapshot the user saw when this turn was queued. */
  graphRevision?: number | undefined;
  nodeId?: string | undefined;
  nodeType?: "text_input" | "image_input" | "image_generation" | "video_generation" | "clip_sequence" | undefined;
  assetId?: string | undefined;
}

/** The artifact bundle and file visible in the preview when this turn is sent. */
export interface SendMessageArtifactContext {
  bundleRoot: string;
  activeFile: string;
}

export interface SendMessageInput {
  taskId: string;
  content: string;
  provider?: AgentProvider;
  model?: AgentModelId;
  imageModel?: ImageModelId;
  videoModel?: VideoModelId;
  reasoningEffort?: AgentReasoningEffort;
  /** One-shot explicit fallback after a named personal-auth failure. */
  authSource?: typeof PROVIDER_AUTH_SOURCES.studio;
  skillIds?: string[];
  skillPlacements?: Array<{ skillId: string; versionId?: string; insertAt: number }>;
  /** MCP installation ids attached via the `/` menu — wire field `app_ids`. */
  appIds?: string[];
  attachments?: PromptAttachment[];
  videoContext?: SendMessageVideoContext;
  artifactContext?: SendMessageArtifactContext;
  /** Persisted user-message id whose original request context should be replayed. */
  retryOfMessageId?: string;
}

export interface SendMessageOptions {
  idempotencyKey?: string;
}

export async function getTaskSession(taskId: string, sessionId?: string | null): Promise<TaskSessionResponse> {
  const sessionQuery = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
  return request<TaskSessionResponse>(`/agent/tasks/${encodeURIComponent(taskId)}/session${sessionQuery}`, {
    schema: TaskSessionResponseSchema,
  });
}

/**
 * What actually goes on the wire for model + reasoning effort.
 *
 * A model with no Studio reasoning axis refuses EVERY tier at admission
 * (`assertRequestedEffortSupported`), so forwarding the user's last selection
 * made the turn fail before it reached a provider. Verified against a local
 * worker: `gpt-5.3-codex` and `cursor/gemini-3.1-pro` both answered
 * `400 reasoning_effort is not supported for this model`, which is every
 * message sent on those two models.
 *
 * Omitting the field is the accepted form — `acceptsRequestedEffort(row, null)`
 * is true — and it lets the provider apply its own default.
 *
 * This is the boundary that owns the question. Hiding the picker control is not
 * enough on its own: the effort travels from stored state, not from the
 * control, so a model switch alone would still have sent a refused tier.
 */
export function buildSendMessageBody(input: SendMessageInput): SendMessageInput {
  if (!input.model || !input.reasoningEffort) return input;
  // Through `reasoningControlFor`, not `supportsReasoning` directly: the wire
  // must answer this the same way the two pickers do, or the request can drift
  // from what the user was offered as the control rules evolve.
  if (reasoningControlFor(input.model) === "none") {
    const { reasoningEffort: _refusedByAdmission, ...rest } = input;
    return rest;
  }
  // A free trial runs up to Medium (`trial-model-policy.ts`): a saved High or
  // Extra High, or the High default, goes out as Medium, which is also what the
  // composer's chip shows. The worker refuses the higher tiers outright. A model
  // that pins its tier (Kimi K3, Gemini 3.8 Flash) refuses Medium too, so on a
  // trial it goes with no tier, the form the worker admits.
  const trial = currentTrialModelPolicy();
  if (trial && reasoningControlFor(input.model) === "fixed") {
    const { reasoningEffort: _pinnedByModel, ...rest } = input;
    return rest;
  }
  return {
    ...input,
    reasoningEffort: trialAgentReasoningEffort(trial, input.model, input.reasoningEffort),
  };
}

/**
 * POST /agent/message — append a user message to the task's chat session
 * and enqueue the agent worker. Returns the persisted ids; the actual
 * stream of envelopes comes back through the SSE handler (see
 * `AgentSessionProvider`).
 */
export async function sendMessage(
  input: SendMessageInput,
  options: SendMessageOptions = {},
): Promise<SendMessageResponse> {
  const body = buildSendMessageBody(input);
  const res = await request<SendMessageResponse>("/agent/message", {
    method: "POST",
    body: body as unknown as Record<string, unknown>,
    ...(options.idempotencyKey !== undefined ? { headers: { "Idempotency-Key": options.idempotencyKey } } : {}),
  });
  const parsed = v.safeParse(SendMessageResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`sendMessage: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}

/** Most nested causes worth naming before a Sentry title stops being groupable. */
const MAX_REPORTED_ISSUES = 3;
const MAX_ISSUE_DETAIL_CHARS = 300;

/**
 * Render valibot issues so the message names the field that actually failed.
 *
 * A union's top-level issue message is only ever "Invalid type: Expected Object
 * but received Object" — the real cause sits in `issue.issues`, one level per
 * union arm, and `v.flatten()` does not recurse into those. Reporting the outer
 * message alone produced production Sentry issues that named no field at all.
 *
 * Leaves are deduped and capped so one malformed payload cannot fan a title out
 * into an unbounded string.
 */
function describeSchemaIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  const leaves: string[] = [];
  const seen = new Set<string>();

  const walk = (issue: v.BaseIssue<unknown>, path: string): void => {
    const key = issue.path?.map((segment) => String(segment.key)).join(".") ?? "";
    const here = [path, key].filter(Boolean).join(".");
    const nested = issue.issues;
    if (nested && nested.length > 0) {
      for (const child of nested) walk(child, here);
      return;
    }
    const label = here ? `${here}: ${issue.message}` : issue.message;
    if (seen.has(label)) return;
    seen.add(label);
    leaves.push(label);
  };

  for (const issue of issues) walk(issue, "");
  const detail = leaves.slice(0, MAX_REPORTED_ISSUES).join("; ");
  return detail.length > MAX_ISSUE_DETAIL_CHARS ? `${detail.slice(0, MAX_ISSUE_DETAIL_CHARS)}…` : detail;
}

/**
 * Validate one SSE-delivered envelope. Caller is responsible for plumbing
 * the EventSource; this helper just normalises + checks the payload.
 *
 * Throws on schema mismatch — silent fallback would let a malformed event
 * pollute downstream state (see AGENTS.md § Conditional gotchas on shallow typeguard traps).
 */
export function parseAgentEventEnvelope(raw: unknown): AgentEventEnvelope {
  const parsed = v.safeParse(AgentEventEnvelopeSchema, raw);
  if (!parsed.success) {
    throw new Error(`parseAgentEventEnvelope: schema mismatch — ${describeSchemaIssues(parsed.issues)}`);
  }
  assertContextCompactionCorrelation(parsed.output);
  return parsed.output;
}

function assertContextCompactionCorrelation(envelope: AgentEventEnvelope): void {
  const payload = envelope.content;
  if (payload.type === "compact_boundary") {
    const hasRequestId = typeof payload.requestId === "string" && payload.requestId.length > 0;
    if ((payload.trigger === "deferred") !== hasRequestId) {
      throw new Error("parseAgentEventEnvelope: schema mismatch — deferred boundary correlation is incomplete");
    }
    return;
  }
  if (payload.type !== "error") return;
  const hasCorrelationField =
    payload.code !== undefined ||
    payload.requestId !== undefined ||
    payload.reason !== undefined ||
    payload.turnContinued !== undefined;
  if (!hasCorrelationField) return;
  if (
    payload.code === undefined ||
    typeof payload.requestId !== "string" ||
    payload.requestId.length === 0 ||
    payload.reason === undefined ||
    payload.turnContinued === undefined
  ) {
    throw new Error("parseAgentEventEnvelope: schema mismatch — deferred error correlation is incomplete");
  }
}

export function isContextCompactionErrorPayload(
  payload: Extract<AgentEventPayload, { type: "error" }>,
): payload is ContextCompactionErrorPayload {
  return (
    payload.code !== undefined &&
    typeof payload.requestId === "string" &&
    payload.reason !== undefined &&
    payload.turnContinued !== undefined
  );
}

/** Parses one camelCased `agent.activity` side event; throws on any other shape. */
export function parseAgentActivityEvent(raw: unknown): AgentActivityEvent {
  const parsed = v.safeParse(AgentActivityEventSchema, raw);
  if (!parsed.success) {
    throw new Error(`parseAgentActivityEvent: schema mismatch — ${describeSchemaIssues(parsed.issues)}`);
  }
  return parsed.output;
}

/** Validate the transient named SSE event before it reaches session state. */
export function parseAgentMessageDeltaEvent(raw: unknown): AgentMessageDeltaEvent {
  const parsed = v.safeParse(AgentMessageDeltaEventSchema, raw);
  if (!parsed.success) {
    throw new Error(`parseAgentMessageDeltaEvent: schema mismatch — ${describeSchemaIssues(parsed.issues)}`);
  }
  return parsed.output;
}

const InterruptSessionResponseSchema = v.object({
  ok: v.literal(true),
  interrupted: v.boolean(),
  status: v.optional(v.nullable(AgentSessionStatusSchema)),
});
export type InterruptSessionResponse = v.InferOutput<typeof InterruptSessionResponseSchema>;

export async function interruptSession(sessionId: string): Promise<InterruptSessionResponse> {
  return request<InterruptSessionResponse>(`/agent/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
    method: "POST",
    schema: InterruptSessionResponseSchema,
  });
}

export async function resetSessionToMessage(sessionId: string, messageId: string): Promise<ResetToMessageResponse> {
  return request<ResetToMessageResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/reset`,
    { method: "POST", schema: ResetToMessageResponseSchema },
  );
}

/**
 * The server bounds the summary at 90 s (`COMPACTION_SUMMARY_TIMEOUT_MS`) plus a
 * load and a commit; the client waits that long rather than retrying under it.
 */
const MANUAL_COMPACTION_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Manually compact the session — summarize the conversation and reset the provider context.
 *
 * The worker's own 5xx is not retried: the first attempt holds a 60 s
 * per-person cooldown, so a retry only came back 429 and replaced the real
 * reason (a timeout, Studio's provider being down) with "try again in 60
 * seconds". A failure that never reached the worker is retried once: one is
 * enough for a deploy's gateway blip, and with a two-minute wait per attempt
 * more would hold the person on a spinner for minutes.
 */
export async function compactSession(sessionId: string): Promise<ManualCompactSessionOutcome> {
  try {
    const response = await request<CompactSessionResponse>(`/agent/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: "POST",
      body: {},
      schema: CompactSessionResponseSchema,
      retry: 1,
      retryAnsweredServerErrors: false,
      timeout: MANUAL_COMPACTION_REQUEST_TIMEOUT_MS,
    });
    return { kind: "response", response };
  } catch (error) {
    const outcome = parseManualCompactionError(error);
    if (outcome) return outcome;
    throw error;
  }
}

function parseManualCompactionError(error: unknown): Exclude<ManualCompactSessionOutcome, { kind: "response" }> | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 402 && v.safeParse(ManualCompactionQuotaErrorSchema, error.body).success) {
    return { kind: "quota_exhausted" };
  }
  const cooldown = error.status === 429 ? v.safeParse(ManualCompactionCooldownErrorSchema, error.body) : null;
  return cooldown?.success ? { kind: "cooldown", retryAfterSeconds: cooldown.output.retry_after_seconds } : null;
}

export async function scheduleSessionCompaction(sessionId: string): Promise<ScheduleSessionCompactionResponse> {
  const result = await request<ScheduleSessionCompactionResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/compact`,
    {
      method: "POST",
      body: { action: "schedule" },
      schema: ScheduleSessionCompactionResponseSchema,
    },
  );
  if (result.sessionId !== sessionId) {
    throw new Error("scheduleSessionCompaction: response session does not match the requested session");
  }
  return result;
}

export async function cancelSessionCompaction(
  sessionId: string,
  requestId: string,
): Promise<CancelSessionCompactionResponse> {
  const result = await request<CancelSessionCompactionResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/compact`,
    {
      method: "POST",
      body: { action: "cancel", requestId },
      schema: CancelSessionCompactionResponseSchema,
    },
  );
  if (result.sessionId !== sessionId || result.requestId !== requestId) {
    throw new Error("cancelSessionCompaction: response correlation does not match the requested session and token");
  }
  return result;
}

export async function createCheckpoint(sessionId: string, note?: string): Promise<CreateCheckpointResponse> {
  const res = await request<CreateCheckpointResponse>(`/agent/sessions/${encodeURIComponent(sessionId)}/checkpoints`, {
    method: "POST",
    body: note ? ({ note } as unknown as Record<string, unknown>) : {},
  });
  const parsed = v.safeParse(CreateCheckpointResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`createCheckpoint: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}

export async function listCheckpoints(sessionId: string): Promise<Checkpoint[]> {
  const res = await request<unknown>(`/agent/sessions/${encodeURIComponent(sessionId)}/checkpoints`);
  const parsed = v.safeParse(ListCheckpointsResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`listCheckpoints: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output.items;
}

export async function restoreCheckpoint(sessionId: string, checkpointId: string): Promise<RestoreCheckpointResponse> {
  const res = await request<RestoreCheckpointResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
    { method: "POST" },
  );
  const parsed = v.safeParse(RestoreCheckpointResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`restoreCheckpoint: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}

export async function listPendingAgentQuestions(sessionId: string): Promise<PendingAgentQuestion[]> {
  const response = await request<v.InferOutput<typeof PendingAgentQuestionsResponseSchema>>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/questions`,
    { schema: PendingAgentQuestionsResponseSchema },
  );
  return response.items;
}

/**
 * The chat's standing reasoning tier is one its model no longer runs, so the
 * answer cannot resume at it (#2988). `choices` are the tiers the person may
 * pick instead, in the composer after Stop: an answer resumes a turn that was
 * already admitted and never carries a tier of its own.
 */
export class ReasoningTierChoiceRequiredError extends Error {
  readonly choices: AgentReasoningEffort[];

  constructor(message: string, choices: AgentReasoningEffort[]) {
    super(message);
    this.name = "ReasoningTierChoiceRequiredError";
    this.choices = choices;
  }
}

/** The worker's wire key for those tiers (`agent-question.ts` `REASONING_EFFORT_CHOICES_FIELD`). */
const REASONING_EFFORT_CHOICES_FIELD = "reasoning_effort_choices";

/** Parse the 400 body's tier choices once, here, so no caller reads raw wire JSON. */
function reasoningEffortChoicesFromError(error: ApiError): AgentReasoningEffort[] | null {
  const body = error.body;
  if (error.status !== 400 || !body || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>)[REASONING_EFFORT_CHOICES_FIELD];
  if (!Array.isArray(raw)) return null;
  const choices = AGENT_REASONING_EFFORTS.filter((tier) => raw.includes(tier));
  return choices.length > 0 ? choices : null;
}

export async function answerAgentQuestion(
  sessionId: string,
  questionId: string,
  input: { selectedOptionIds: string[]; freeText?: string | null },
): Promise<AnswerAgentQuestionResponse> {
  return request<AnswerAgentQuestionResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}/answer`,
    {
      method: "POST",
      body: {
        selectedOptionIds: input.selectedOptionIds,
        freeText: input.freeText ?? null,
      },
      schema: AnswerAgentQuestionResponseSchema,
    },
  ).catch((err: unknown) => {
    const choices = err instanceof ApiError ? reasoningEffortChoicesFromError(err) : null;
    throw choices ? new ReasoningTierChoiceRequiredError(err instanceof Error ? err.message : "", choices) : err;
  });
}
