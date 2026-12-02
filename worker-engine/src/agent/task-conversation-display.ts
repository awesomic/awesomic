import { z } from "zod/v4";
import {
  SOMIC_STUDIO_PLAN_TOOL_NAMES,
  STUDIO_PLAN_STATUS_VALUES,
  StudioPlanCreateInputSchema,
  StudioPlanDeleteInputSchema,
  StudioPlanUpdateInputSchema,
} from "@/agent/capabilities/studio-plan-tool.ts";
import { readRecap } from "@/agent/chat-recap.ts";
import { INSTANT_READ_MAX_CHARS } from "@/agent/instant-read.ts";
import { parseAgentMessageExecutionContext, toAgentMessageRouteProvenance } from "@/agent/message-execution-context.ts";
import { sanitizeTaskConversationError } from "@/agent/public-agent-envelope.ts";
import type { TaskConversationRow } from "@/agent/task-conversation-query.ts";
import {
  type TaskConversationUserPresentation,
  userMessagePresentation,
} from "@/agent/task-conversation-user-presentation.ts";
import { readTurnResult, turnResultToWire } from "@/agent/turn-result.ts";
import { type TurnSettlementNotice, toTurnSettlementNotice } from "@/agent/turn-settlement-notice.ts";
import {
  PROVIDER_AUTH_SOURCES,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_PROVIDERS,
  type ProviderAuthSource,
  type ProviderSubscriptionErrorCode,
  type ProviderSubscriptionProvider,
} from "@/integrations/provider-subscription-contract.ts";
import { isProjectChatDeliveryInput } from "@/projects/project-chat-delivery-input.ts";
import { RUNTIME_BACKEND_KINDS } from "@/runtime/runtime-wire.ts";
import {
  AGENT_BOOT_NOTE_KIND_INSTANT_READ,
  AGENT_EVENT_TYPE_BOOT_NOTE,
  AGENT_PROVIDER_IDS,
  AGENT_TURN_FAILURE_CAUSES,
  type AgentInterruptReason,
  type AgentMessageRouteProvenance,
  type AgentProviderId,
  type AgentTurnFailureCause,
  isAgentInterruptReason,
  RUNTIME_BACKEND_PROVENANCE_FIELD_NAME,
} from "@/shared/types/events.ts";
import type { TurnResultWire } from "@/shared/types/turn-result.ts";
import { isValidUUID } from "@/shared/validation.ts";

const SESSION_STATUS_VALUES = new Set([
  "idle",
  "queued",
  "running",
  "awaiting_user",
  "interrupted",
  "error",
  "archived",
]);
/** Mirrors `RUNTIME_BACKEND_KINDS`; a value outside it is not projected. */
const RUNTIME_BACKEND_KIND_VALUES = new Set<string>(RUNTIME_BACKEND_KINDS);
const MODEL_FALLBACK_DIRECTIONS = new Set(["retry", "revert", "sticky"]);
const AGENT_TURN_FAILURE_CAUSE_SET = new Set<string>(AGENT_TURN_FAILURE_CAUSES);
const AGENT_PROVIDER_ID_SET = new Set<string>(AGENT_PROVIDER_IDS);
const COMPACT_TRIGGERS = new Set(["manual", "auto", "deferred"]);
const QUESTION_STATUSES = new Set(["pending", "answered"]);
const PLAN_TOOL_NAMES = new Set<string>(SOMIC_STUDIO_PLAN_TOOL_NAMES);
const PLAN_CREATE_TOOL = "mcp__studio_plan__plan_create";
const PLAN_UPDATE_TOOL = "mcp__studio_plan__plan_update";
const PLAN_DELETE_TOOL = "mcp__studio_plan__plan_delete";
export const TASK_CONVERSATION_GROUPED_MESSAGE_TYPES = new Set([
  "tool_use",
  "tool_result",
  "thinking",
  "sub_agent",
  "tool_summary",
]);
export const TASK_CONVERSATION_AUTHOR_NAME_MAX_LENGTH = 200;
export const TASK_CONVERSATION_AGENT_POST_TITLE_MAX_LENGTH = 200;
export const TASK_CONVERSATION_AUTHOR_AVATAR_URL_MAX_LENGTH = 2_048;
export const TASK_CONVERSATION_CLIENT_LABEL_MAX_LENGTH = 200;

const StudioPlanResultSchema = z.object({
  task_id: z.string().min(1).max(40),
  status: z.enum(STUDIO_PLAN_STATUS_VALUES).optional(),
  subject: z.string().min(1).max(200).optional(),
  active_form: z.string().min(1).max(200).optional(),
});

interface DisplayBase {
  id: string;
  epoch_index: number;
  seq: number;
  created_at: string;
}

/**
 * A reload-safe, server-projected account of the route accepted for a user
 * message. It deliberately reports ImageGen funding, not a charge: the latter
 * is true only after the host observes an upstream media occurrence.
 */
interface AgentExecutionReceipt {
  requested_provider: string | null;
  requested_model: string | null;
  effective_provider: string;
  effective_model: string | null;
  reasoning_effort: string | null;
  reason: string | null;
  /** Present only after the host broker durably observed an ImageGen occurrence. */
  host_observed_image_gen?: {
    model: string;
    funding: "studio";
  };
  studio_media_funding: "studio" | null;
}

export type TaskConversationDisplayItem =
  | (DisplayBase & {
      type: "message";
      source_session_id: string;
      role: "user" | "assistant";
      text: string;
      model: string | null;
      /**
       * Present only on a user message whose stored context recorded what was
       * requested. Absent — not null — on a transcript written before
       * Cursor-first provenance, because the honest answer there is "unknown",
       * and copying the effective tuple into the requested slot would
       * manufacture a request the user never made.
       */
      route?: AgentMessageRouteProvenance;
      author?: SafeTaskConversationAuthor | null;
      author_via: { client_label: string } | null;
      /** Present only on a note another chat's agent posted into this chat. */
      agent_post?: TaskConversationAgentPost;
      /** Present only on the user row Studio wrote to continue a reply it cut off; names the cut. */
      continuation?: AgentInterruptReason;
      /** Present only on an assistant reply that carries Studio's short recap (`agent/chat-recap.ts`). */
      recap?: string;
      /** Present only on an assistant reply whose turn made something to look at (`agent/turn-result.ts`). */
      result?: TurnResultWire;
      receipt?: AgentExecutionReceipt;
      /**
       * Present only on an assistant reply whose turn needs the settlement
       * explained. Absent — not null — on every ordinary reply, so the common
       * case adds no bytes and the client renders nothing.
       */
      settlement?: TurnSettlementNotice;
      /** User rows only: the chips the message was sent with; each absent when empty. */
      skills?: TaskConversationUserPresentation["skills"];
      apps?: TaskConversationUserPresentation["apps"];
      attachments?: TaskConversationUserPresentation["attachments"];
      comments?: TaskConversationUserPresentation["comments"];
      brief?: TaskConversationUserPresentation["brief"];
    })
  | (DisplayBase & {
      type: "instant_read";
      source_session_id: string;
      text: string;
    })
  | (DisplayBase & {
      type: "lifecycle";
      status: string;
      trial_stop?: { reason: "trial_daily_used"; refills_at?: string; ends_at?: string };
      provider_auth_failure?: ProviderAuthFailureFields;
    })
  | (DisplayBase & {
      type: "question";
      source_session_id: string;
      question_id: string;
      header: string;
      question: string;
      options: SafeQuestionOption[];
      multi_select: boolean;
      allow_free_text: boolean;
      status: "pending" | "answered";
      selected_option_ids: string[];
      free_text: string | null;
    })
  | (DisplayBase & {
      type: "answer";
      question_id: string;
      selected_option_ids: string[];
      selected_options: SafeQuestionOption[];
      free_text: string | null;
      text: string;
    })
  | (DisplayBase & {
      type: "file";
      source_session_id: string;
      path: string;
      size: number;
      mime_type: string;
      deleted_at: string | null;
    })
  | (DisplayBase & {
      type: "compact_marker";
      compacted_through_seq: number;
      trigger: "manual" | "auto" | "deferred";
    })
  | (DisplayBase & {
      type: "model_fallback";
      trigger: string;
      direction: "retry" | "revert" | "sticky";
      original_model: string;
      fallback_model: string;
      category: string | null;
      explanation: string | null;
    })
  | (DisplayBase & {
      type: "error";
      message: string;
      recoverable: boolean;
      cause_code: AgentTurnFailureCause | null;
      /** Present only when the provider was actually invoked for this failure. */
      provider?: AgentProviderId;
    })
  | (DisplayBase & {
      type: "plan_card";
      action: "create" | "update" | "delete";
      plan_item_id: string | null;
      subject: string | null;
      active_form: string | null;
      status: "pending" | "in_progress" | "completed" | "deleted" | null;
    })
  | (DisplayBase & {
      type: "tool_group";
      session_id: string;
      from_seq: number;
      to_seq: number;
      tool_names: string[];
      /** Calls per tool, for the plain-language summary of a collapsed group. */
      tool_calls?: Array<{ name: string; count: number }>;
      call_count: number;
      thinking_count: number;
      subagent_count: number;
      previews: string[];
      content_truncated: true;
    });

export function countsTowardConversationPage(item: TaskConversationDisplayItem): boolean {
  switch (item.type) {
    case "message":
    case "instant_read":
    case "question":
    case "file":
    case "error":
    case "plan_card":
      return true;
    // An answer renders inside its question card, not as its own row.
    case "answer":
    case "tool_group":
      return false;
    case "lifecycle":
    case "compact_marker":
    case "model_fallback":
      return false;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

interface SafeQuestionOption {
  id: string;
  label: string;
  description: string;
  preview: string | null;
}

export type SafeTaskConversationAuthor =
  | { id: string; name: string; avatar_url: string | null; detached?: never }
  | { detached: true; name: "Former teammate"; avatar_url: null; id?: never };

export interface TaskConversationDisplayOptions {
  includeAuthor?: boolean;
  /** Send calls per tool on a tool group; only a reader that knows the field asks for it. */
  includeToolCalls?: boolean;
  /**
   * Send `result` on an assistant reply that made something to look at; only a reader that knows
   * the field asks for it, since an older reader's strict schema would reject the page.
   */
  includeResult?: boolean;
  /**
   * Send the provider-auth failure fields on a turn's error lifecycle (the card
   * the chat draws for it); only a reader that knows them asks, since an older
   * reader's strict lifecycle schema would reject the page.
   */
  includeProviderAuthFailure?: boolean;
  /**
   * Also send `account_id` on that failure (a terms refusal names the owner's
   * account); asked for separately, since a reader on the first opt-in parses
   * the failure object strictly.
   */
  includeProviderAuthAccount?: boolean;
}

/**
 * What the chat's provider-auth card needs from a failed turn's lifecycle row,
 * the same fields the live session stream already carries for it: the closed
 * error code, the provider, the funding source when the turn had one, and the
 * root message the card's owner check and retry key on. On a terms refusal, and
 * only for a reader that asks, the opaque id of the account it is about: only
 * its owner can resolve it to a label. Never an account label.
 */
interface ProviderAuthFailureFields {
  error_code: ProviderSubscriptionErrorCode;
  provider: ProviderSubscriptionProvider;
  auth_source?: ProviderAuthSource;
  account_id?: string;
  session_id: string;
  parent_id: string;
}

function providerAuthFailureFields(
  content: Record<string, unknown>,
  row: TaskConversationRow,
  includeAccount: boolean,
): ProviderAuthFailureFields | null {
  const code = content.error_code;
  const provider = content.provider;
  const authSource = content.auth_source;
  const accountId = content.account_id;
  if (
    content.status !== "error" ||
    typeof code !== "string" ||
    !Object.hasOwn(PROVIDER_SUBSCRIPTION_ERROR_COPY, code) ||
    typeof provider !== "string" ||
    !(PROVIDER_SUBSCRIPTION_PROVIDERS as readonly string[]).includes(provider) ||
    row.parentId === null ||
    !isValidUUID(row.parentId)
  ) {
    return null;
  }
  return {
    error_code: code as ProviderSubscriptionErrorCode,
    provider: provider as ProviderSubscriptionProvider,
    ...(typeof authSource === "string" && (PROVIDER_AUTH_SOURCES as readonly string[]).includes(authSource)
      ? { auth_source: authSource as ProviderAuthSource }
      : {}),
    ...(includeAccount && code === "risk_ack_required" && typeof accountId === "string" && isValidUUID(accountId)
      ? { account_id: accountId }
      : {}),
    session_id: row.sessionId,
    parent_id: row.parentId,
  };
}

export function serializeTaskConversationRow(
  row: TaskConversationRow,
  options: TaskConversationDisplayOptions = {},
): TaskConversationDisplayItem | null {
  if (
    !isRecord(row.content) ||
    (row.messageType !== AGENT_EVENT_TYPE_BOOT_NOTE && row.content.type !== row.messageType)
  ) {
    return null;
  }
  const base: DisplayBase = {
    id: row.id,
    epoch_index: row.epochIndex,
    seq: row.seq,
    created_at: row.createdAt.toISOString(),
  };
  const content = row.content;

  switch (row.messageType) {
    case "message": {
      if (
        (content.role !== "user" && content.role !== "assistant") ||
        content.role !== row.role ||
        typeof content.text !== "string"
      ) {
        return null;
      }
      // The labeled note already shows a cross-chat delivery; its turn-input
      // row is not a second message the person typed.
      if (isProjectChatDeliveryInput(content)) return null;
      // Structured by construction, so it does NOT pass through
      // `sanitizeTaskConversationError`: that sanitizer rewrites free-text error
      // prose, and a notice made only of closed enums, an opaque id, and
      // bounded counts has nothing for it to flatten. Keeping the notice off the
      // error path is what makes it survive to the browser.
      const settlement = content.role === "assistant" ? toTurnSettlementNotice(row.settlement) : null;
      // The execution context is stored on the user message — the turn the user
      // asked for — so that is where the requested/effective pair belongs. The
      // assistant reply already carries the effective model in `model`.
      const route = content.role === "user" ? toAgentMessageRouteProvenance(content) : undefined;
      const agentPost = content.role === "assistant" ? parseTaskConversationAgentPost(content.agentPost) : null;
      const recap = content.role === "assistant" ? readRecap(content) : null;
      const result = options.includeResult && content.role === "assistant" ? readTurnResult(content) : null;
      const message: TaskConversationDisplayItem = {
        ...base,
        type: "message",
        source_session_id: row.sessionId,
        role: content.role,
        text: content.text,
        model:
          content.role === "assistant" && typeof content.model === "string" ? boundedText(content.model, 200) : null,
        author_via: content.role === "user" ? parseTaskConversationAuthorVia(content.author) : null,
        ...(route ? { route } : {}),
        ...(settlement ? { settlement } : {}),
        ...(agentPost ? { agent_post: agentPost } : {}),
        ...(recap ? { recap } : {}),
        ...(result ? { result: turnResultToWire(result) } : {}),
        ...(content.role === "user" && isAgentInterruptReason(content.continuation)
          ? { continuation: content.continuation }
          : {}),
        ...(content.role === "user" ? executionReceipt(content, row.hostObservedImageGen) : {}),
        ...(content.role === "user" ? userMessagePresentation(content) : {}),
      };
      return content.role === "user" && options.includeAuthor
        ? {
            ...message,
            author: parseTaskConversationAuthor(content.author === undefined ? row.legacyAuthor : content.author),
          }
        : message;
    }
    case AGENT_EVENT_TYPE_BOOT_NOTE: {
      const text = boundedCodePointText(content.text, INSTANT_READ_MAX_CHARS);
      if (row.role !== "system" || content.kind !== AGENT_BOOT_NOTE_KIND_INSTANT_READ || text === null) {
        return null;
      }
      return {
        ...base,
        type: "instant_read",
        source_session_id: row.sessionId,
        text,
      };
    }
    case "lifecycle": {
      if (typeof content.status !== "string" || !SESSION_STATUS_VALUES.has(content.status)) return null;
      // The runtime, a trial stop and a provider-auth failure are the lifecycle
      // extras that have to survive a reload: provenance and notices, not
      // transient status. Everything else on the payload is deliberately dropped here.
      const runtimeBackend = content[RUNTIME_BACKEND_PROVENANCE_FIELD_NAME];
      const carriesRuntime = typeof runtimeBackend === "string" && RUNTIME_BACKEND_KIND_VALUES.has(runtimeBackend);
      const trialStop = isRecord(content.trial_stop) ? content.trial_stop : null;
      const trialRefillsAt =
        trialStop?.reason === "trial_daily_used" &&
        typeof trialStop.refills_at === "string" &&
        Number.isFinite(Date.parse(trialStop.refills_at))
          ? new Date(trialStop.refills_at).toISOString()
          : null;
      const trialEndsAt =
        trialStop?.reason === "trial_daily_used" &&
        typeof trialStop.ends_at === "string" &&
        Number.isFinite(Date.parse(trialStop.ends_at))
          ? new Date(trialStop.ends_at).toISOString()
          : null;
      const providerAuthFailure = options.includeProviderAuthFailure
        ? providerAuthFailureFields(content, row, options.includeProviderAuthAccount === true)
        : null;
      return {
        ...base,
        type: "lifecycle",
        status: content.status,
        ...(carriesRuntime ? { [RUNTIME_BACKEND_PROVENANCE_FIELD_NAME]: runtimeBackend } : {}),
        ...(providerAuthFailure ? { provider_auth_failure: providerAuthFailure } : {}),
        ...(trialRefillsAt || trialEndsAt
          ? {
              trial_stop: {
                reason: "trial_daily_used",
                ...(trialRefillsAt ? { refills_at: trialRefillsAt } : {}),
                ...(trialEndsAt ? { ends_at: trialEndsAt } : {}),
              },
            }
          : {}),
      };
    }
    case "agent_question": {
      const options = parseQuestionOptions(content.options);
      const selectedOptionIds = parseStringArray(content.selectedOptionIds, 100);
      if (
        typeof content.questionId !== "string" ||
        typeof content.header !== "string" ||
        typeof content.question !== "string" ||
        options === null ||
        typeof content.multiSelect !== "boolean" ||
        typeof content.allowFreeText !== "boolean" ||
        typeof content.status !== "string" ||
        !QUESTION_STATUSES.has(content.status) ||
        selectedOptionIds === null ||
        !optionalNullableString(content.freeText)
      ) {
        return null;
      }
      return {
        ...base,
        type: "question",
        source_session_id: row.sessionId,
        question_id: content.questionId,
        header: content.header,
        question: content.question,
        options,
        multi_select: content.multiSelect,
        allow_free_text: content.allowFreeText,
        status: content.status as "pending" | "answered",
        selected_option_ids: selectedOptionIds,
        free_text: typeof content.freeText === "string" ? content.freeText : null,
      };
    }
    case "agent_answer": {
      const selectedOptionIds = parseStringArray(content.selectedOptionIds, 100);
      const selectedOptions = parseQuestionOptions(content.selectedOptions);
      if (
        typeof content.questionId !== "string" ||
        selectedOptionIds === null ||
        selectedOptions === null ||
        !optionalNullableString(content.freeText) ||
        typeof content.text !== "string"
      ) {
        return null;
      }
      return {
        ...base,
        type: "answer",
        question_id: content.questionId,
        selected_option_ids: selectedOptionIds,
        selected_options: selectedOptions,
        free_text: typeof content.freeText === "string" ? content.freeText : null,
        text: content.text,
      };
    }
    case "file_write": {
      if (
        typeof content.path !== "string" ||
        content.path.length === 0 ||
        content.path.length > 4_096 ||
        typeof content.size !== "number" ||
        !Number.isSafeInteger(content.size) ||
        content.size < 0 ||
        typeof content.mimeType !== "string" ||
        content.mimeType.length > 256 ||
        !optionalNullableString(content.deletedAt)
      ) {
        return null;
      }
      return {
        ...base,
        type: "file",
        source_session_id: row.sessionId,
        path: content.path,
        size: content.size,
        mime_type: content.mimeType,
        deleted_at: typeof content.deletedAt === "string" ? content.deletedAt : null,
      };
    }
    case "compact_boundary":
      return typeof content.compactedThroughSeq === "number" &&
        Number.isSafeInteger(content.compactedThroughSeq) &&
        typeof content.trigger === "string" &&
        COMPACT_TRIGGERS.has(content.trigger)
        ? {
            ...base,
            type: "compact_marker",
            compacted_through_seq: content.compactedThroughSeq,
            trigger: content.trigger as "manual" | "auto" | "deferred",
          }
        : null;
    case "model_fallback": {
      const trigger = boundedText(content.trigger, 200);
      const originalModel = boundedText(content.originalModel, 200);
      const fallbackModel = boundedText(content.fallbackModel, 200);
      if (
        trigger === null ||
        originalModel === null ||
        fallbackModel === null ||
        typeof content.direction !== "string" ||
        !MODEL_FALLBACK_DIRECTIONS.has(content.direction)
      ) {
        return null;
      }
      return {
        ...base,
        type: "model_fallback",
        trigger,
        direction: content.direction as "retry" | "revert" | "sticky",
        original_model: originalModel,
        fallback_model: fallbackModel,
        category: boundedNullableText(content.category, 200),
        explanation: boundedNullableText(content.explanation, 500),
      };
    }
    case "error": {
      if (typeof content.message !== "string" || typeof content.recoverable !== "boolean") return null;
      // Parsed before sanitizing: the sanitizer needs the cause to tell the
      // bounded restore diagnosis apart from an arbitrary crash message.
      const causeCode =
        typeof content.cause_code === "string" && AGENT_TURN_FAILURE_CAUSE_SET.has(content.cause_code)
          ? (content.cause_code as AgentTurnFailureCause)
          : null;
      const provider =
        content.cause_code == null &&
        typeof content.provider === "string" &&
        AGENT_PROVIDER_ID_SET.has(content.provider as AgentProviderId)
          ? (content.provider as AgentProviderId)
          : undefined;
      return {
        ...base,
        type: "error",
        message: sanitizeTaskConversationError(content.message, causeCode, provider),
        recoverable: content.recoverable,
        cause_code: causeCode,
        ...(provider ? { provider } : {}),
      };
    }
    case "tool_use":
      return serializeStudioPlanAction(base, content, row.pairedToolResultContent);
    default:
      return null;
  }
}

function executionReceipt(
  content: Record<string, unknown>,
  hostObservedImageGen: unknown,
): { receipt?: AgentExecutionReceipt } {
  try {
    const context = parseAgentMessageExecutionContext(content);
    if (!context) return {};
    const observedImageGen = parseHostObservedImageGen(hostObservedImageGen);
    return {
      receipt: {
        requested_provider: context.requestedProvider ?? null,
        requested_model: context.requestedModel ?? null,
        effective_provider: context.provider,
        effective_model: context.model ?? null,
        reasoning_effort: context.reasoningEffort ?? null,
        reason: context.routingReason ?? null,
        ...(observedImageGen ? { host_observed_image_gen: observedImageGen } : {}),
        studio_media_funding: context.studioMediaPolicy ? "studio" : null,
      },
    };
  } catch {
    // A malformed legacy JSON blob must not make task history unavailable.
    return {};
  }
}

function parseHostObservedImageGen(value: unknown): { model: string; funding: "studio" } | null {
  if (!isRecord(value) || value.funding !== "studio") return null;
  const model = boundedText(value.model, 200);
  return model ? { model, funding: "studio" } : null;
}

function serializeStudioPlanAction(
  base: DisplayBase,
  content: Record<string, unknown>,
  pairedToolResultContent: unknown,
): TaskConversationDisplayItem | null {
  if (typeof content.toolName !== "string" || !PLAN_TOOL_NAMES.has(content.toolName) || !isRecord(content.input)) {
    return null;
  }
  const result = parseStudioPlanResult(pairedToolResultContent);
  if (content.toolName === PLAN_CREATE_TOOL) {
    const parsed = StudioPlanCreateInputSchema.safeParse(content.input);
    if (!parsed.success) return null;
    return {
      ...base,
      type: "plan_card",
      action: "create",
      plan_item_id: result?.task_id ?? null,
      subject: result?.subject ?? parsed.data.subject,
      active_form: result?.active_form ?? parsed.data.active_form ?? parsed.data.subject,
      status: result?.status ?? "pending",
    };
  }
  if (content.toolName === PLAN_UPDATE_TOOL) {
    const parsed = StudioPlanUpdateInputSchema.safeParse(content.input);
    if (!parsed.success) return null;
    return {
      ...base,
      type: "plan_card",
      action: "update",
      plan_item_id: result?.task_id ?? parsed.data.task_id,
      subject: result?.subject ?? parsed.data.subject ?? null,
      active_form: result?.active_form ?? parsed.data.active_form ?? null,
      status: result?.status ?? parsed.data.status ?? null,
    };
  }
  if (content.toolName === PLAN_DELETE_TOOL) {
    const parsed = StudioPlanDeleteInputSchema.safeParse(content.input);
    if (!parsed.success) return null;
    return {
      ...base,
      type: "plan_card",
      action: "delete",
      plan_item_id: parsed.data.task_id,
      subject: null,
      active_form: null,
      status: "deleted",
    };
  }
  return null;
}

function parseStudioPlanResult(raw: unknown): z.infer<typeof StudioPlanResultSchema> | null {
  if (!isRecord(raw) || raw.type !== "tool_result" || raw.isError === true) return null;
  const direct = StudioPlanResultSchema.safeParse(raw.output);
  if (direct.success) return direct.data;
  const text = toolResultText(raw.output);
  if (text === null) return null;
  try {
    const parsed = StudioPlanResultSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toolResultText(output: unknown): string | null {
  if (typeof output === "string") return output;
  const parts = Array.isArray(output)
    ? output
    : isRecord(output) && Array.isArray(output.content)
      ? output.content
      : isRecord(output) && isRecord(output.success) && Array.isArray(output.success.content)
        ? output.success.content
        : null;
  if (!parts) return null;
  const text = parts
    .map((part) => {
      if (!isRecord(part)) return "";
      if (typeof part.text === "string") return part.text;
      return isRecord(part.text) && typeof part.text.text === "string" ? part.text.text : "";
    })
    .join("");
  return text || null;
}

function parseQuestionOptions(raw: unknown): SafeQuestionOption[] | null {
  if (!Array.isArray(raw) || raw.length > 100) return null;
  const options: SafeQuestionOption[] = [];
  for (const value of raw) {
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      typeof value.label !== "string" ||
      typeof value.description !== "string" ||
      !optionalNullableString(value.preview)
    ) {
      return null;
    }
    options.push({
      id: value.id,
      label: value.label,
      description: value.description,
      preview: typeof value.preview === "string" ? value.preview : null,
    });
  }
  return options;
}

function parseStringArray(raw: unknown, max: number): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max || !raw.every((item) => typeof item === "string")) return null;
  return raw;
}

function parseTaskConversationAuthor(raw: unknown): SafeTaskConversationAuthor | null {
  if (isRecord(raw) && raw.detached === true && Object.keys(raw).length === 1) {
    return { detached: true, name: "Former teammate", avatar_url: null };
  }
  if (!isRecord(raw) || typeof raw.id !== "string" || !isValidUUID(raw.id)) return null;
  const name = boundedText(raw.name, TASK_CONVERSATION_AUTHOR_NAME_MAX_LENGTH);
  const avatarUrl =
    raw.avatarUrl === null ? null : boundedText(raw.avatarUrl, TASK_CONVERSATION_AUTHOR_AVATAR_URL_MAX_LENGTH);
  if (name === null || (avatarUrl === null && raw.avatarUrl !== null)) return null;
  return {
    id: raw.id,
    name,
    avatar_url: avatarUrl,
  };
}

function parseTaskConversationAuthorVia(raw: unknown): { client_label: string } | null {
  if (!isRecord(raw) || !isRecord(raw.via)) return null;
  const clientLabel = boundedText(raw.via.clientLabel, TASK_CONVERSATION_CLIENT_LABEL_MAX_LENGTH);
  return clientLabel === null ? null : { client_label: clientLabel };
}

export interface TaskConversationAgentPost {
  source_chat_id: string;
  source_title: string;
  requested_by_name: string | null;
}

/**
 * The origin of a project-chat note, reduced to what the label shows. The
 * source chat id only links back; opening it still goes through that chat's
 * own access check. Malformed origins render as an ordinary reply.
 */
function parseTaskConversationAgentPost(raw: unknown): TaskConversationAgentPost | null {
  if (!isRecord(raw) || typeof raw.sourceTaskId !== "string" || !isValidUUID(raw.sourceTaskId)) return null;
  const title = boundedText(raw.sourceTitle, TASK_CONVERSATION_AGENT_POST_TITLE_MAX_LENGTH);
  if (title === null) return null;
  const requestedBy = isRecord(raw.requestedBy) ? raw.requestedBy.name : undefined;
  return {
    source_chat_id: raw.sourceTaskId,
    source_title: title,
    requested_by_name: boundedText(requestedBy, TASK_CONVERSATION_AUTHOR_NAME_MAX_LENGTH),
  };
}

function optionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function boundedCodePointText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && Array.from(value).length <= max ? value : null;
}

function boundedNullableText(value: unknown, max: number): string | null {
  return value === null || value === undefined ? null : boundedText(value, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
