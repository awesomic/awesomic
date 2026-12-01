import type { PoolClient } from "pg";
import {
  ARTIFACT_CONTEXT_MESSAGE_FIELD,
  type ArtifactContext,
  extractPromptArtifactContext,
} from "@/agent/artifact-context.ts";
import { readStoredBrief } from "@/agent/brief-planner/compose-brief.ts";
import {
  AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD,
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  type AgentMessageExecutionContext,
  parseAgentMessageExecutionContext,
} from "@/agent/message-execution-context.ts";
import { extractPromptAttachments } from "@/agent/prompt-attachments.ts";
import { extractPromptVideoContext, type VideoSelectionContext } from "@/agent/video-selection-context.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, ValidationError } from "@/shared/index.ts";
import type { BriefMessageWire } from "@/shared/types/brief-plan.ts";
import type { AgentProviderId, AgentSessionStatus } from "@/shared/types/events.ts";

type PgQueryable = Pick<PgPool, "query">;

export interface AgentMessageRetrySource {
  messageId: string;
  sessionId: string;
  provider: AgentProviderId;
  model?: string;
  content: string;
  skillIds: string[];
  skillPlacements: Array<{ skillId: string; insertAt: number }>;
  attachments: Array<{ type: "file" | "image"; fileId: string; mask?: { fileId: string }; insertAt?: number }>;
  executionContext?: AgentMessageExecutionContext;
  videoContext?: VideoSelectionContext;
  artifactContext?: ArtifactContext;
  /** The planned brief the source message carried, so the retried message keeps "Your brief". */
  brief?: BriefMessageWire;
}

/**
 * A retry is normally pinned to its original execution route. The exception is
 * a Cursor-routed turn with a recent typed operational failure: replay its
 * durable native selection once instead of repeating an unhealthy Cursor path.
 */
export function resolveCursorOperationalRetryFallback(
  source: AgentMessageRetrySource,
  cursorSuppressed: boolean,
): { provider: AgentProviderId; model?: string } | null {
  const context = source.executionContext;
  const requestedProvider = context?.[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD];
  if (!cursorSuppressed || source.provider !== "cursor" || !requestedProvider || requestedProvider === "cursor") {
    return null;
  }
  const requestedModel = context?.[AGENT_MESSAGE_REQUESTED_MODEL_FIELD];
  return {
    provider: requestedProvider,
    ...(requestedModel ? { model: requestedModel } : {}),
  };
}

/**
 * The requested provider/model a retry inherits from its source turn.
 *
 * A retry deliberately re-runs the source's EFFECTIVE route — a Cursor attempt
 * may already have changed the workspace, so replaying it natively would be a
 * different turn rather than the same one again. The pair the user *chose* is
 * a separate, durable fact about that turn's lineage.
 *
 * Deriving the requested pair from the effective one collapses the two: a
 * Cursor-routed `claude` turn records `requestedProvider: "cursor"` on its
 * first retry, and the ask the user actually made is gone from the record with
 * no user action that changed it. Only a new user-authored selection may move
 * the requested pair.
 *
 * A source with no recorded requested provider predates those provenance
 * fields, so its effective pair is the only ask on record and is returned as
 * is. The requested provider and model travel together: a route that recorded
 * a provider but no model asked for that provider's default, and inheriting
 * the effective model there would invent a request the user never made.
 */
export function resolveRetryRequestedIdentity(source: AgentMessageRetrySource): {
  provider: AgentProviderId;
  model?: string;
} {
  const requestedProvider = source.executionContext?.[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD];
  if (!requestedProvider) {
    return { provider: source.provider, ...(source.model ? { model: source.model } : {}) };
  }
  const requestedModel = source.executionContext?.[AGENT_MESSAGE_REQUESTED_MODEL_FIELD];
  return { provider: requestedProvider, ...(requestedModel ? { model: requestedModel } : {}) };
}

export interface AgentMessageRetryAttempt {
  messageId: string;
  sessionId: string;
  sessionStatus: AgentSessionStatus;
}

export interface AcceptedAgentMessageReplay {
  messageId: string;
  sessionId: string;
  queued: boolean;
}

interface RetryMessageRow {
  id: string;
  session_id: string;
  task_id: string;
  session_status: AgentSessionStatus;
  provider: AgentProviderId;
  requested_model: string | null;
  role: string;
  message_type: string;
  content: unknown;
}

const INVALID_RETRY_TARGET_MESSAGE = "retry_of_message_id must reference a user message for this task";
const AGENT_MESSAGE_RETRY_LOCK_DOMAIN = "awesomic:agent-message-explicit-retry:v1";

function parseContent(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ValidationError(INVALID_RETRY_TARGET_MESSAGE, {
      retry_of_message_id: "invalid retry target",
    });
  }
}

function retryTargetError(): ValidationError {
  return new ValidationError(INVALID_RETRY_TARGET_MESSAGE, {
    retry_of_message_id: "invalid retry target",
  });
}

async function loadMessageRow(pool: PgQueryable, messageId: string): Promise<RetryMessageRow | null> {
  const result = await pool.query<RetryMessageRow>(
    `SELECT m.id::text,
            m.session_id::text,
            s.task_id::text,
            s.status AS session_status,
            s.provider,
            s.requested_model,
            m.role,
            m.message_type,
            m.content
       FROM agent_messages m
       JOIN agent_sessions s ON s.id = m.session_id
      WHERE m.id = $1`,
    [messageId],
  );
  return result.rows[0] ?? null;
}

function parsePersistedUserMessageContent(row: RetryMessageRow): Record<string, unknown> | null {
  if (row.role !== "user" || row.message_type !== "message") return null;
  let raw: unknown;
  try {
    raw = parseContent(row.content);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const content = raw as Record<string, unknown>;
  return content.type === "message" && content.role === "user" && typeof content.text === "string" ? content : null;
}

export async function findAcceptedAgentMessageReplay(
  pool: PgQueryable,
  input: { taskId: string; messageId: string },
): Promise<AcceptedAgentMessageReplay | null> {
  const row = await loadMessageRow(pool, input.messageId);
  if (!row || row.task_id !== input.taskId) return null;
  const content = parsePersistedUserMessageContent(row);
  if (!content) return null;
  let executionContext: AgentMessageExecutionContext | undefined;
  try {
    executionContext = parseAgentMessageExecutionContext(content);
  } catch {
    return null;
  }
  return {
    messageId: row.id,
    sessionId: row.session_id,
    // Legacy rows predate accepted-response provenance. Replaying them as a
    // direct acceptance is the conservative UX fallback; seq cannot
    // distinguish a queued follow-up from a later direct turn.
    queued: executionContext?.[AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD] ?? false,
  };
}

export async function loadAgentMessageRetrySource(
  pool: PgQueryable,
  input: { taskId: string; messageId: string },
): Promise<AgentMessageRetrySource> {
  const row = await loadMessageRow(pool, input.messageId);
  if (!row || row.task_id !== input.taskId || row.role !== "user" || row.message_type !== "message") {
    throw retryTargetError();
  }

  const raw = parseContent(row.content);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw retryTargetError();
  const content = raw as Record<string, unknown>;
  if (content.type !== "message" || content.role !== "user" || typeof content.text !== "string") {
    throw retryTargetError();
  }

  const rawSkills = content.skills ?? [];
  if (!Array.isArray(rawSkills)) throw retryTargetError();
  const skillIds: string[] = [];
  const skillPlacements: Array<{ skillId: string; insertAt: number }> = [];
  for (const rawSkill of rawSkills) {
    if (!rawSkill || typeof rawSkill !== "object" || Array.isArray(rawSkill)) throw retryTargetError();
    const skill = rawSkill as Record<string, unknown>;
    if (
      typeof skill.id !== "string" ||
      !isValidUUID(skill.id) ||
      typeof skill.slug !== "string" ||
      typeof skill.name !== "string"
    ) {
      throw retryTargetError();
    }
    skillIds.push(skill.id);
    if (skill.insertAt !== undefined) {
      if (
        typeof skill.insertAt !== "number" ||
        !Number.isInteger(skill.insertAt) ||
        skill.insertAt < 0 ||
        skill.insertAt > content.text.length
      ) {
        throw retryTargetError();
      }
      skillPlacements.push({ skillId: skill.id, insertAt: skill.insertAt });
    }
  }

  const promptAttachments = extractPromptAttachments(content);
  const rawAttachments = content.attachments ?? [];
  if (!Array.isArray(rawAttachments) || promptAttachments.length !== rawAttachments.length) {
    throw retryTargetError();
  }
  const attachments = promptAttachments.map((attachment) => ({
    type: attachment.type,
    fileId: attachment.fileId,
    ...(attachment.type === "image" && attachment.mask ? { mask: { fileId: attachment.mask.fileId } } : {}),
    ...(attachment.insertAt !== undefined ? { insertAt: attachment.insertAt } : {}),
  }));
  if (
    attachments.some(
      (attachment) =>
        !isValidUUID(attachment.fileId) || (attachment.mask !== undefined && !isValidUUID(attachment.mask.fileId)),
    )
  ) {
    throw retryTargetError();
  }

  const videoContext = extractPromptVideoContext(content);
  if (content.videoContext !== undefined && !videoContext) throw retryTargetError();
  const artifactContext = extractPromptArtifactContext(content);
  if (content[ARTIFACT_CONTEXT_MESSAGE_FIELD] !== undefined && !artifactContext) throw retryTargetError();
  const brief = readStoredBrief(content);
  if (brief === "invalid") throw retryTargetError();
  let executionContext: AgentMessageExecutionContext | undefined;
  try {
    executionContext = parseAgentMessageExecutionContext(content);
  } catch {
    throw retryTargetError();
  }

  return {
    messageId: row.id,
    sessionId: row.session_id,
    provider: executionContext?.provider ?? row.provider,
    ...(executionContext
      ? executionContext.model
        ? { model: executionContext.model }
        : {}
      : row.requested_model
        ? { model: row.requested_model }
        : {}),
    content: content.text,
    skillIds,
    skillPlacements,
    attachments,
    ...(executionContext ? { executionContext } : {}),
    ...(videoContext ? { videoContext } : {}),
    ...(artifactContext ? { artifactContext } : {}),
    ...(brief ? { brief } : {}),
  };
}

export async function findAgentMessageRetryAttempt(
  pool: PgQueryable,
  input: { taskId: string; messageId: string },
): Promise<AgentMessageRetryAttempt | null> {
  const row = await loadMessageRow(pool, input.messageId);
  if (!row) return null;
  if (row.task_id !== input.taskId || row.role !== "user" || row.message_type !== "message") {
    throw retryTargetError();
  }
  const raw = parseContent(row.content);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw retryTargetError();
  const content = raw as Record<string, unknown>;
  if (content.type !== "message" || content.role !== "user" || typeof content.text !== "string") {
    throw retryTargetError();
  }
  return {
    messageId: row.id,
    sessionId: row.session_id,
    sessionStatus: row.session_status,
  };
}

export interface AgentMessageRetryLock {
  client: PoolClient;
  release(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export async function acquireAgentMessageRetryLock(pool: PgPool, messageId: string): Promise<AgentMessageRetryLock> {
  const client = await pool.connect();
  const lockKey = `${AGENT_MESSAGE_RETRY_LOCK_DOMAIN}:${messageId}`;
  try {
    await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [lockKey]);
  } catch (error) {
    client.release(error instanceof Error ? error : new Error("agent message retry lock failed"));
    throw error;
  }
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    let connectionReleased = false;
    try {
      await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [lockKey]);
    } catch (error) {
      client.release(error instanceof Error ? error : new Error("agent message retry unlock failed"));
      connectionReleased = true;
    }
    if (!connectionReleased) client.release();
  };
  return {
    client,
    release,
    [Symbol.asyncDispose]: release,
  };
}
