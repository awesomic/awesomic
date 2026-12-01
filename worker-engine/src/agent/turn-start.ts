/**
 * Shared primitives for starting a v2 agent turn. Extracted from the
 * POST /agent/message route so the scheduler's `startScheduledTurn` reuses the
 * exact same seq/envelope/publish + model-validation contract instead of
 * cloning it (AGENTS.md § Non-negotiable implementation rules root-cause, §14 no parallel implementation).
 *
 * Both callers: (1) claim/resolve a session, (2) appendAndPublishUserMessage,
 * (3) publishQueuedLifecycle, (4) enqueue the turn. The worker then emits
 * `running` on pickup, so the user honestly sees queued → running.
 */

import { createHash, randomUUID } from "node:crypto";
import { ARTIFACT_CONTEXT_MESSAGE_FIELD, type ArtifactContext } from "@/agent/artifact-context.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD,
  type AgentMessageExecutionContext,
} from "@/agent/message-execution-context.ts";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { VideoSelectionContext } from "@/agent/video-selection-context.ts";
import { SCHEDULED_FIRE_MESSAGE_FIELD, type ScheduledFireMarker } from "@/scheduling/scheduled-fire-apps.ts";
import { ValidationError } from "@/shared/index.ts";
import { BRIEF_MESSAGE_FIELD, type BriefMessageWire } from "@/shared/types/brief-plan.ts";
import type {
  AgentEventEnvelope,
  AgentProviderId,
  MessageAuthorPayload,
  PromptAppPayload,
  PromptSkillPayload,
} from "@/shared/types/events.ts";

/**
 * Every model id the provider boundary accepts, grouped by provider.
 *
 * These were four hand-maintained arrays that had to be kept equal to the
 * capability catalog by hand — a second declaration of which models exist,
 * beside the one that declares what those models actually do. The catalog is
 * the declaration now, and this is its projection: a row added there is
 * accepted here without a second edit, and there is no way for the two to
 * disagree about a model's provider.
 *
 * Selectable Claude models (the UI picker in ui/src/lib/agent-models.ts) are
 * Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5. `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5`,
 * `claude-sonnet-5`, `claude-haiku-4-5`, `claude-opus-4-8[1m]` and `claude-sonnet-4-6` are
 * retired from the picker but stay accepted here (the
 * catalog marks them `selectable: false`) so in-flight tasks stored on those
 * models keep running.
 *
 * Cursor-namespaced ids keep model→provider unambiguous (providerForScheduleModel
 * returns the first provider whose list contains the id, so a Cursor model must
 * never collide with a claude/codex id). The `cursor/` prefix is stripped to the
 * real cursor-agent `--model` value in cursor/cli-args.ts.
 */
export const AGENT_MODELS_BY_PROVIDER: Record<AgentProviderId, readonly string[]> = Object.freeze(
  CAPABILITY_ROWS.reduce<Record<AgentProviderId, string[]>>(
    (grouped, row) => {
      grouped[row.provider].push(row.id);
      return grouped;
    },
    { claude: [], codex: [], opencode: [], cursor: [] },
  ),
);

/**
 * The default model each provider uses when a turn omits one. Declared in
 * `default-models.ts` and re-exported here for this module's existing callers:
 * the provider adapters resolve the same defaults and must not import a module
 * that reaches the session store and the chat event bus.
 */
export { DEFAULT_MODEL_BY_PROVIDER } from "./default-models.ts";

/** Throw if a caller-supplied model is not valid for the provider (undefined = use default). */
export function assertSupportedModel(model: string | undefined, provider: AgentProviderId): void {
  if (model === undefined) return;
  if (AGENT_MODELS_BY_PROVIDER[provider].includes(model)) return;
  throw new ValidationError("model is not supported for provider", {
    model: `must be one of: ${AGENT_MODELS_BY_PROVIDER[provider].join(", ")}`,
  });
}

/** Throw if a new caller-selected turn names a replay-only catalog model. */
export function assertSelectableModel(model: string | undefined, provider: AgentProviderId): void {
  assertSupportedModel(model, provider);
  if (model === undefined) return;
  const row = CAPABILITY_ROWS.find((candidate) => candidate.provider === provider && candidate.id === model);
  if (row?.selectable) return;
  const selectableModels = CAPABILITY_ROWS.filter(
    (candidate) => candidate.provider === provider && candidate.selectable,
  ).map((candidate) => candidate.id);
  throw new ValidationError("model is not selectable for new turns", {
    model: `must be one of: ${selectableModels.join(", ")}`,
  });
}

const AGENT_MESSAGE_ID_DOMAIN = "agent_message:";
const AGENT_RETRY_MESSAGE_ID_DOMAIN = "agent_retry_message:";

function deriveScopedAgentMessageId(domain: string, taskId: string, key: string): string {
  const bytes = Buffer.from(
    createHash("sha256").update(domain).update(taskId).update(":").update(key).digest().subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Derive the stable message id used to dedupe HTTP retries for one task + Idempotency-Key pair. */
export function deriveAgentMessageId(taskId: string, idempotencyKey: string): string {
  return deriveScopedAgentMessageId(AGENT_MESSAGE_ID_DOMAIN, taskId, idempotencyKey);
}

/**
 * Derive one stable, globally non-colliding message id for an explicit retry.
 * The separate hash domain prevents a caller-chosen normal Idempotency-Key from
 * colliding with a retry attempt that retains that same logical request key.
 */
export function deriveAgentRetryMessageId(taskId: string, idempotencyKey: string, retryOfMessageId: string): string {
  return deriveScopedAgentMessageId(AGENT_RETRY_MESSAGE_ID_DOMAIN, taskId, `${idempotencyKey}:${retryOfMessageId}`);
}

/** What a user message carries, before its seq is allocated. */
export interface UserMessageInput {
  sessionId: string;
  content: string;
  author: MessageAuthorPayload;
  skills: readonly PromptSkillPayload[];
  apps?: readonly PromptAppPayload[];
  attachments: readonly PromptAttachment[];
  executionContext?: AgentMessageExecutionContext;
  /** Video Studio selection carried on this message (project + node + take). */
  videoContext?: VideoSelectionContext;
  /** Artifact bundle/file visible when this message was sent. */
  artifactContext?: ArtifactContext;
  /** The structured brief the brief planner composed (AWE-242). */
  brief?: BriefMessageWire;
  /** A scheduled fire's apps verdict (`scheduling/scheduled-fire-apps.ts`); only the scheduler writes it. */
  scheduledFire?: ScheduledFireMarker;
  messageId?: string;
}

/** A user message envelope at a given seq; the caller owns allocating and persisting it. */
export function userMessageEnvelope(input: UserMessageInput & { seq: number }): AgentEventEnvelope {
  const skills = input.skills.length > 0 ? { skills: [...input.skills] } : {};
  const apps = input.apps && input.apps.length > 0 ? { apps: [...input.apps] } : {};
  const attachments = input.attachments.length > 0 ? { attachments: [...input.attachments] } : {};
  const executionContext = input.executionContext
    ? { [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: input.executionContext }
    : {};
  const videoContext = input.videoContext ? { videoContext: input.videoContext } : {};
  const artifactContext = input.artifactContext ? { [ARTIFACT_CONTEXT_MESSAGE_FIELD]: input.artifactContext } : {};
  const brief = input.brief ? { [BRIEF_MESSAGE_FIELD]: input.brief } : {};
  const scheduledFire = input.scheduledFire ? { [SCHEDULED_FIRE_MESSAGE_FIELD]: input.scheduledFire } : {};
  return {
    id: input.messageId ?? randomUUID(),
    session_id: input.sessionId,
    seq: input.seq,
    role: "user",
    message_type: "message",
    content: {
      type: "message",
      role: "user",
      text: input.content,
      author: input.author,
      ...skills,
      ...apps,
      ...attachments,
      ...executionContext,
      ...videoContext,
      ...artifactContext,
      ...scheduledFire,
      ...brief,
    },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

/** Persist a user message envelope at the next seq without live delivery. */
export async function appendUserMessage(
  input: UserMessageInput & { store: AgentSessionStore },
): Promise<AgentEventEnvelope> {
  const envelope = userMessageEnvelope({ ...input, seq: (await input.store.latestSeq(input.sessionId)) + 1 });
  await input.store.appendMessage(envelope);
  return envelope;
}

/** Persist + broadcast a user message envelope at the next seq. Returns the envelope. */
export async function appendAndPublishUserMessage(input: {
  store: AgentSessionStore;
  bus: ChatEventBus;
  sessionId: string;
  content: string;
  author: MessageAuthorPayload;
  skills: readonly PromptSkillPayload[];
  apps?: readonly PromptAppPayload[];
  attachments: readonly PromptAttachment[];
  executionContext?: AgentMessageExecutionContext;
  /** Video Studio selection carried on this message (project + node + take). */
  videoContext?: VideoSelectionContext;
  /** Artifact bundle/file visible when this message was sent. */
  artifactContext?: ArtifactContext;
  /** The structured brief the brief planner composed (AWE-242). */
  brief?: BriefMessageWire;
  /** A scheduled fire's apps verdict (`scheduling/scheduled-fire-apps.ts`); only the scheduler writes it. */
  scheduledFire?: ScheduledFireMarker;
  messageId?: string;
}): Promise<AgentEventEnvelope> {
  const envelope = await appendUserMessage(input);
  input.bus.publish(envelope);
  return envelope;
}

/**
 * Surface the queued state to the live SSE stream immediately. The DB status is
 * already `queued` from the session claim, but the session pill is driven off
 * lifecycle envelopes — without this the turn shows "loading" until the worker
 * emits `running` on pickup. `afterSeq` is the seq of the just-appended user
 * message; the lifecycle lands at the next seq.
 */
export async function appendQueuedLifecycle(input: {
  store: AgentSessionStore;
  sessionId: string;
  afterSeq: number;
}): Promise<AgentEventEnvelope> {
  const envelope = buildQueuedLifecycleEnvelope({ sessionId: input.sessionId, seq: input.afterSeq + 1 });
  await input.store.appendMessage(envelope);
  return envelope;
}

/** Build the canonical queued lifecycle envelope for any durable turn admission path. */
export function buildQueuedLifecycleEnvelope(input: {
  sessionId: string;
  seq: number;
  id?: string;
  createdAt?: Date;
}): AgentEventEnvelope {
  return {
    id: input.id ?? randomUUID(),
    session_id: input.sessionId,
    seq: input.seq,
    role: "system",
    message_type: "lifecycle",
    content: { type: "lifecycle", status: "queued" },
    parent_id: null,
    subagent_id: null,
    created_at: input.createdAt ?? new Date(),
  };
}

export async function publishQueuedLifecycle(input: {
  store: AgentSessionStore;
  bus: ChatEventBus;
  sessionId: string;
  afterSeq: number;
}): Promise<AgentEventEnvelope> {
  const envelope = await appendQueuedLifecycle(input);
  input.bus.publish(envelope);
  return envelope;
}
