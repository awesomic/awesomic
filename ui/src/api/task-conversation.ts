import * as v from "valibot";
import { buildQuery } from "../utils/query-builder";
import {
  AGENT_TURN_FAILURE_CAUSES,
  AgentInterruptReasonSchema,
  AgentProviderSchema,
  AgentRouteProvenanceSchema,
  AgentSessionStatusSchema,
  MessageCommentRefSchema,
  PromptAppPayloadSchema,
  PromptAttachmentSchema,
  PromptSkillPayloadSchema,
  RUNTIME_BACKEND_KINDS,
} from "./agent-session";
import { BriefMessagePayloadSchema } from "./brief-planner";
import { request } from "./client";
import { PROVIDER_AUTH_SOURCE_VALUES } from "./provider-auth-contract";
import { PERSISTED_PROVIDER_SUBSCRIPTION_ERROR_CODES, PROVIDER_SUBSCRIPTION_PROVIDERS } from "./provider-subscriptions";
import { OptionalTurnResultSchema } from "./turn-result";

export const TASK_CONVERSATION_DEFAULT_LIMIT = 50;
export const TASK_CONVERSATION_MAX_LIMIT = 500;
export const TASK_CONVERSATION_INSTANT_READ_MAX_CHARS = 280;
export const TASK_CONVERSATION_COMPACT_TRIGGERS = ["manual", "auto", "deferred"] as const;

const DisplayBaseSchema = v.strictObject({
  id: v.string(),
  epochIndex: v.pipe(v.number(), v.integer(), v.minValue(1)),
  seq: v.pipe(v.number(), v.integer(), v.minValue(0)),
  createdAt: v.string(),
});
const AgentReceiptReasoningEffortSchema = v.picklist(["low", "medium", "high", "xhigh"]);

export const TaskConversationAuthorSchema = v.union([
  v.strictObject({ id: v.string(), name: v.string(), avatarUrl: v.nullable(v.string()) }),
  v.strictObject({ detached: v.literal(true), name: v.literal("Former teammate"), avatarUrl: v.null() }),
]);
export type TaskConversationAuthor = v.InferOutput<typeof TaskConversationAuthorSchema>;

const QuestionOptionSchema = v.strictObject({
  id: v.string(),
  label: v.string(),
  description: v.string(),
  preview: v.nullable(v.string()),
});

/**
 * Post-provider settlement for the turn this assistant reply belongs to.
 *
 * Structured on purpose. The worker's public error boundary rewrites
 * unrecognized message prose into one generic sentence on both SSE and REST, so
 * the server sends no sentence at all: closed enums, an opaque support id, and
 * bounded counts only. Chat surfaces retain the structured record for receipts
 * and logs while suppressing settlement copy.
 *
 * Mirrors `worker-engine/src/agent/turn-settlement-notice.ts` (parity-tested).
 */
export const TURN_SETTLEMENT_NOTICE_STATES = [
  "settlement_pending",
  "settled",
  "settlement_failed",
  "archived",
] as const;
export const WORKSPACE_BRIDGE_PHASES = [
  "host_context_enumeration",
  "sandbox_context_write",
  "sandbox_context_archive",
  "host_context_apply",
  "sandbox_runtime_reached",
  "unclassified",
] as const;
export const WORKSPACE_BRIDGE_FAILURE_REASONS = [
  "host_enumeration_incomplete",
  "host_path_unreadable",
  "sandbox_write_failed",
  "sandbox_selection_incomplete",
  "host_apply_failed",
  "host_apply_rollback_failed",
  "sandbox_runtime_replaced",
  "sandbox_workspace_empty",
  "unclassified",
] as const;
/** A safety action taken after a cause already existed — never a cause itself. */
export const WORKSPACE_BRIDGE_SECONDARY_ACTIONS = ["provider_replay_refused"] as const;
export const TURN_SETTLEMENT_PUBLIC_SKIP_REASONS = [
  "already_saved",
  "too_large",
  "unavailable",
  "not_required",
  "change_not_applied",
  "save_incomplete",
] as const;
/** Mirrors the worker's public settlement path-sample boundary. */
export const TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT = 20;
/** Mirrors the worker's combined pull/project-file skip-group boundary. */
export const TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT = 64;
/** Mirrors worker-engine/src/agent/task-conversation-display.ts `TOOL_GROUP_MAX_TOOL_NAMES`. */
export const TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_NAMES = 20;
/** Mirrors `TOOL_GROUP_MAX_TOOL_CALL_ENTRIES` in the worker. */
export const TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_CALL_ENTRIES = 40;
/** Mirrors worker-engine/src/agent/task-conversation-display.ts `TOOL_GROUP_MAX_PREVIEWS`. */
export const TASK_CONVERSATION_TOOL_GROUP_MAX_PREVIEWS = 5;

export type WorkspaceBridgePhase = (typeof WORKSPACE_BRIDGE_PHASES)[number];
export type WorkspaceBridgeFailureReason = (typeof WORKSPACE_BRIDGE_FAILURE_REASONS)[number];
export type WorkspaceBridgeSecondaryAction = (typeof WORKSPACE_BRIDGE_SECONDARY_ACTIONS)[number];
export type TurnSettlementPublicSkipReason = (typeof TURN_SETTLEMENT_PUBLIC_SKIP_REASONS)[number];

function hasUnsafeTurnSettlementDisplayCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) as number;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x206f)
    ) {
      return true;
    }
  }
  return false;
}

function isTurnSettlementPublicPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("/") &&
    !hasUnsafeTurnSettlementDisplayCharacter(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const PublicSettlementPathSchema = v.pipe(
  v.string(),
  v.check(isTurnSettlementPublicPath, "Settlement paths must be structurally safe to display"),
);
const PublicSettlementPathSampleSchema = v.pipe(
  v.array(PublicSettlementPathSchema),
  v.maxLength(TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT),
);
const PublicSettlementCountSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const PositivePublicSettlementCountSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

const ExactCountedPathsSchema = v.pipe(
  v.strictObject({
    count: PublicSettlementCountSchema,
    paths: PublicSettlementPathSampleSchema,
    pathsOmittedCount: v.optional(PublicSettlementCountSchema),
  }),
  v.check(
    ({ count, paths, pathsOmittedCount }) => count === paths.length + (pathsOmittedCount ?? 0),
    "Settlement path count must match its sample and omitted count",
  ),
);

const SettlementSkipSchema = v.pipe(
  v.strictObject({
    source: v.picklist(["pull", "project_files"]),
    reason: v.picklist(TURN_SETTLEMENT_PUBLIC_SKIP_REASONS),
    count: PositivePublicSettlementCountSchema,
    /** Older workers omitted this field; those receipts asserted an exact count. */
    countCertainty: v.optional(v.picklist(["exact", "lower_bound"]), "exact"),
    paths: PublicSettlementPathSampleSchema,
    pathsOmittedCount: v.optional(PublicSettlementCountSchema),
  }),
  v.check(
    ({ count, paths, pathsOmittedCount }) => paths.length + (pathsOmittedCount ?? 0) <= count,
    "Settlement skip path knowledge cannot exceed its count",
  ),
);

const SettlementLossSchema = v.pipe(
  v.strictObject({
    certainty: v.picklist(["none", "known", "unknown"]),
    knownCount: PublicSettlementCountSchema,
    knownPaths: PublicSettlementPathSampleSchema,
    knownPathsOmittedCount: v.optional(PublicSettlementCountSchema),
  }),
  v.check(
    ({ knownCount, knownPaths, knownPathsOmittedCount }) =>
      knownCount === knownPaths.length + (knownPathsOmittedCount ?? 0),
    "Settlement known loss count must match its sample and omitted count",
  ),
  v.check(
    ({ certainty, knownCount }) =>
      (certainty === "none" && knownCount === 0) ||
      (certainty === "known" && knownCount > 0) ||
      certainty === "unknown",
    "Settlement loss certainty must match its known path count",
  ),
);

const SettlementReceiptSchema = v.pipe(
  v.strictObject({
    publishedCount: v.optional(PublicSettlementCountSchema),
    publishedOmittedCount: v.optional(PublicSettlementCountSchema),
    published: v.pipe(
      v.array(
        v.strictObject({
          path: PublicSettlementPathSchema,
          url: v.pipe(
            v.string(),
            v.url(),
            v.check((value) => new URL(value).protocol === "https:", "Published settlement URLs must use HTTPS"),
          ),
        }),
      ),
      v.maxLength(TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT),
    ),
    publicationFailuresCount: v.optional(PublicSettlementCountSchema),
    publicationFailuresOmittedCount: v.optional(PublicSettlementCountSchema),
    publicationFailures: v.pipe(
      v.array(
        v.strictObject({
          path: PublicSettlementPathSchema,
          reason: v.literal("publication_failed"),
        }),
      ),
      v.maxLength(TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT),
      v.check(
        (failures) => new Set(failures.map((failure) => failure.path)).size === failures.length,
        "Settlement publication failure paths must be unique",
      ),
    ),
    synced: ExactCountedPathsSchema,
    skipped: v.pipe(v.array(SettlementSkipSchema), v.maxLength(TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT)),
    loss: SettlementLossSchema,
  }),
  v.check(
    ({
      published,
      publishedCount,
      publishedOmittedCount,
      publicationFailures,
      publicationFailuresCount,
      publicationFailuresOmittedCount,
    }) => {
      const publishedPairIsAbsent = publishedCount === undefined && publishedOmittedCount === undefined;
      const publishedPairIsComplete =
        publishedCount !== undefined &&
        publishedOmittedCount !== undefined &&
        publishedCount === published.length + publishedOmittedCount;
      const failurePairIsAbsent =
        publicationFailuresCount === undefined && publicationFailuresOmittedCount === undefined;
      const failurePairIsComplete =
        publicationFailuresCount !== undefined &&
        publicationFailuresOmittedCount !== undefined &&
        publicationFailuresCount === publicationFailures.length + publicationFailuresOmittedCount;
      return (publishedPairIsAbsent || publishedPairIsComplete) && (failurePairIsAbsent || failurePairIsComplete);
    },
    "Settlement publication counts must match their samples and omitted counts",
  ),
);

export const TurnSettlementNoticeSchema = v.strictObject({
  state: v.picklist(TURN_SETTLEMENT_NOTICE_STATES),
  supportId: v.nullable(v.string()),
  primary: v.nullable(
    v.strictObject({
      phase: v.picklist(WORKSPACE_BRIDGE_PHASES),
      reason: v.picklist(WORKSPACE_BRIDGE_FAILURE_REASONS),
    }),
  ),
  secondary: v.nullable(
    v.strictObject({
      action: v.picklist(WORKSPACE_BRIDGE_SECONDARY_ACTIONS),
      count: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  ),
  /** Optional for rolling compatibility with workers deployed before receipts. */
  receipt: v.optional(SettlementReceiptSchema),
});
export type TurnSettlementNotice = v.InferOutput<typeof TurnSettlementNoticeSchema>;

const AgentExecutionReceiptSchema = v.strictObject({
  requestedProvider: v.nullable(AgentProviderSchema),
  requestedModel: v.nullable(v.string()),
  effectiveProvider: AgentProviderSchema,
  effectiveModel: v.nullable(v.string()),
  reasoningEffort: v.nullable(AgentReceiptReasoningEffortSchema),
  reason: v.nullable(v.string()),
  /** Present only for a durable host-observed ImageGen occurrence. */
  hostObservedImageGen: v.optional(
    v.strictObject({
      model: v.string(),
      funding: v.literal("studio"),
    }),
  ),
  /** Funding authorization only. A media charge is never inferred by the UI. */
  studioMediaFunding: v.nullable(v.literal("studio")),
});
export type AgentExecutionReceipt = v.InferOutput<typeof AgentExecutionReceiptSchema>;

const MessageSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("message"),
  sourceSessionId: v.string(),
  role: v.picklist(["user", "assistant"]),
  text: v.string(),
  model: v.nullable(v.string()),
  /** Absent on a user message whose stored context predates Cursor-first
   *  provenance — the server omits it rather than guessing a request. */
  route: v.optional(AgentRouteProvenanceSchema),
  author: v.optional(v.nullable(TaskConversationAuthorSchema)),
  authorVia: v.optional(v.nullable(v.strictObject({ clientLabel: v.string() }))),
  /** Present only on a note another chat's agent posted into this chat. */
  agentPost: v.optional(
    v.strictObject({ sourceChatId: v.string(), sourceTitle: v.string(), requestedByName: v.nullable(v.string()) }),
  ),
  /** Present only on the user row Studio wrote to continue a reply it cut off; names the cut. */
  continuation: v.optional(AgentInterruptReasonSchema),
  /** Present only on an assistant reply that carries Studio's short recap. */
  recap: v.optional(v.string()),
  /** Present only on an assistant reply whose turn made something to look at. */
  result: OptionalTurnResultSchema,
  receipt: v.optional(AgentExecutionReceiptSchema),
  /**
   * Absent on every ordinary reply: the server sends it only when a turn's
   * settlement is something the designer would want explained.
   */
  settlement: v.optional(TurnSettlementNoticeSchema),
  /** User rows only: the chips the message was sent with; each absent when empty. */
  skills: v.optional(v.array(PromptSkillPayloadSchema)),
  apps: v.optional(v.array(PromptAppPayloadSchema)),
  attachments: v.optional(v.array(PromptAttachmentSchema)),
  /** Only on the first user message of a built brief (AWE-242). */
  brief: v.optional(BriefMessagePayloadSchema),
  // The stored comment target may be null; the chip shows an empty page then.
  comments: v.optional(
    v.array(
      v.object({
        ...MessageCommentRefSchema.entries,
        page: v.pipe(
          v.nullable(v.string()),
          v.transform((page) => page ?? ""),
        ),
      }),
    ),
  ),
});
const InstantReadSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("instant_read"),
  sourceSessionId: v.string(),
  text: v.pipe(
    v.string(),
    v.nonEmpty(),
    v.check(
      (value) => Array.from(value).length <= TASK_CONVERSATION_INSTANT_READ_MAX_CHARS,
      `Instant Read text must be at most ${TASK_CONVERSATION_INSTANT_READ_MAX_CHARS} characters`,
    ),
  ),
});
const LifecycleSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("lifecycle"),
  status: AgentSessionStatusSchema,
  /**
   * Which runtime the turn actually ran on. `strictObject` REJECTS an
   * undeclared key rather than stripping it, so the server widening its
   * lifecycle projection without this line would fail the whole transcript
   * parse — a stricter failure than the silent-strip trap the SSE schema has.
   */
  runtimeBackend: v.optional(v.picklist(RUNTIME_BACKEND_KINDS)),
  /** A free trial stopped this turn: today's allowance ran out. */
  trialStop: v.optional(
    v.strictObject({
      reason: v.literal("trial_daily_used"),
      refillsAt: v.optional(v.string()),
      endsAt: v.optional(v.string()),
    }),
  ),
  /**
   * A turn that ended on a personal-account failure (requested with
   * `include_provider_auth_failure`): what the provider-auth card needs, the
   * same fields the live session stream carries.
   */
  providerAuthFailure: v.optional(
    v.strictObject({
      errorCode: v.picklist(PERSISTED_PROVIDER_SUBSCRIPTION_ERROR_CODES),
      provider: v.picklist(PROVIDER_SUBSCRIPTION_PROVIDERS),
      authSource: v.optional(v.picklist(PROVIDER_AUTH_SOURCE_VALUES)),
      /** On a terms refusal (requested with `include_provider_auth_account`): the account it is about. */
      accountId: v.optional(v.string()),
      sessionId: v.string(),
      parentId: v.string(),
    }),
  ),
});
const QuestionSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("question"),
  sourceSessionId: v.string(),
  questionId: v.string(),
  header: v.string(),
  question: v.string(),
  options: v.array(QuestionOptionSchema),
  multiSelect: v.boolean(),
  allowFreeText: v.boolean(),
  status: v.picklist(["pending", "answered"]),
  selectedOptionIds: v.array(v.string()),
  freeText: v.nullable(v.string()),
});
const AnswerSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("answer"),
  questionId: v.string(),
  selectedOptionIds: v.array(v.string()),
  selectedOptions: v.array(QuestionOptionSchema),
  freeText: v.nullable(v.string()),
  text: v.string(),
});
const FileSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("file"),
  sourceSessionId: v.string(),
  path: v.string(),
  size: v.pipe(v.number(), v.integer(), v.minValue(0)),
  mimeType: v.string(),
  deletedAt: v.nullable(v.string()),
});
const CompactMarkerSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("compact_marker"),
  compactedThroughSeq: v.pipe(v.number(), v.integer(), v.minValue(0)),
  trigger: v.picklist(TASK_CONVERSATION_COMPACT_TRIGGERS),
});
const ModelFallbackSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("model_fallback"),
  trigger: v.string(),
  direction: v.picklist(["retry", "revert", "sticky"]),
  originalModel: v.string(),
  fallbackModel: v.string(),
  category: v.nullable(v.string()),
  explanation: v.nullable(v.string()),
});
const ErrorSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("error"),
  message: v.string(),
  recoverable: v.boolean(),
  /** Trusted effective route for an adapter-extracted provider message. */
  provider: v.optional(AgentProviderSchema),
  /** Structured, non-secret real cause; null for rows written before this shipped or that never classified. */
  causeCode: v.nullable(v.picklist(AGENT_TURN_FAILURE_CAUSES)),
});
const PlanCardSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("plan_card"),
  action: v.picklist(["create", "update", "delete"]),
  planItemId: v.nullable(v.string()),
  subject: v.nullable(v.string()),
  activeForm: v.nullable(v.string()),
  status: v.nullable(v.picklist(["pending", "in_progress", "completed", "deleted"])),
});

const NonNegativeIntegerSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
/** Tool, thinking, and sub-agent rows between two readable items; detail loads on demand by seq range. */
const ToolGroupSchema = v.strictObject({
  ...DisplayBaseSchema.entries,
  type: v.literal("tool_group"),
  sessionId: v.string(),
  fromSeq: NonNegativeIntegerSchema,
  toSeq: NonNegativeIntegerSchema,
  toolNames: v.pipe(v.array(v.string()), v.maxLength(TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_NAMES)),
  /** Calls per tool; absent from a server that predates it. */
  toolCalls: v.optional(
    v.pipe(
      v.array(v.strictObject({ name: v.string(), count: NonNegativeIntegerSchema })),
      v.maxLength(TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_CALL_ENTRIES),
    ),
  ),
  callCount: NonNegativeIntegerSchema,
  thinkingCount: NonNegativeIntegerSchema,
  subagentCount: NonNegativeIntegerSchema,
  previews: v.pipe(v.array(v.string()), v.maxLength(TASK_CONVERSATION_TOOL_GROUP_MAX_PREVIEWS)),
  contentTruncated: v.literal(true),
});

export const TaskConversationItemSchema = v.variant("type", [
  MessageSchema,
  InstantReadSchema,
  LifecycleSchema,
  QuestionSchema,
  AnswerSchema,
  FileSchema,
  CompactMarkerSchema,
  ModelFallbackSchema,
  ErrorSchema,
  PlanCardSchema,
  ToolGroupSchema,
]);
export type TaskConversationItem = v.InferOutput<typeof TaskConversationItemSchema>;
export type TaskConversationPlanCard = v.InferOutput<typeof PlanCardSchema>;
export type TaskConversationToolGroup = v.InferOutput<typeof ToolGroupSchema>;

export const TaskConversationPageSchema = v.strictObject({
  items: v.array(TaskConversationItemSchema),
  nextCursor: v.nullable(v.string()),
  hasMore: v.boolean(),
});
export type TaskConversationPage = v.InferOutput<typeof TaskConversationPageSchema>;

export const TASK_CONVERSATION_PATH = (taskId: string): string =>
  `/agent/tasks/${encodeURIComponent(taskId)}/conversation`;
export const TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM = "include_author";
/** Asks the server for calls per tool on a tool group; a server without it ignores the parameter. */
export const TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM = "include_tool_calls";
/** Asks for `result` on an assistant reply that made something to look at; a server without it ignores the parameter. */
export const TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM = "include_result";
/** Asks for the provider-auth card fields on a failed turn's lifecycle row; a server without it ignores the parameter. */
export const TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM = "include_provider_auth_failure";
/**
 * Asks for `accountId` on that card's fields; a server without it ignores the
 * parameter. Separate because a bundle on the first parameter alone parses the
 * fields strictly.
 */
export const TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM = "include_provider_auth_account";

export interface FetchTaskConversationOptions {
  cursor?: string | null;
  limit?: number;
  signal?: AbortSignal;
}

export async function fetchTaskConversation(
  taskId: string,
  options: FetchTaskConversationOptions = {},
): Promise<TaskConversationPage> {
  const limit = options.limit ?? TASK_CONVERSATION_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > TASK_CONVERSATION_MAX_LIMIT) {
    throw new Error(`task conversation limit must be an integer between 1 and ${TASK_CONVERSATION_MAX_LIMIT}`);
  }
  const path = `${TASK_CONVERSATION_PATH(taskId)}${buildQuery({
    limit,
    cursor: options.cursor ?? undefined,
    [TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM]: "true",
    [TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM]: "true",
    [TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM]: "true",
    [TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM]: "true",
    [TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM]: "true",
  })}`;
  return request<TaskConversationPage>(path, {
    schema: TaskConversationPageSchema,
    retry: false,
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
