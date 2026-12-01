import { parseStoredRouteDecision, type StoredRouteDecisionV1 } from "@/agent/model-capabilities/persistence.ts";
import type { BillingIdentity, RouteDecisionV1 } from "@/agent/model-capabilities/types.ts";
import type { AgentMessageRouteProvenance, AgentProviderId } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";
import type { AgentReasoningEffort } from "./providers/provider.ts";

export const AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD = "executionContext" as const;
export const AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD = "acceptedResponseQueued" as const;
export const AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD = "requestedProvider" as const;
export const AGENT_MESSAGE_REQUESTED_MODEL_FIELD = "requestedModel" as const;
export const AGENT_MESSAGE_ROUTING_REASON_FIELD = "routingReason" as const;
export const STUDIO_MEDIA_POLICY_STANDARD = Object.freeze({ kind: "standard" as const });

export interface StudioMediaPolicy {
  kind: "standard";
}

export const AGENT_MESSAGE_BILLING_IDENTITY_FIELD = "billingIdentity" as const;
/**
 * The team this turn was admitted against and is billed to (`turn_payer_team_id` when the
 * turn was accepted). Usage written after admission — the broker reconcilers' late settlement
 * included — reads it back (`billing/turn-payer-team.ts`), so a sender who leaves a team
 * mid-turn cannot move the bill onto another team. Absent on turns admitted before it was
 * recorded and in a chat without a team; absent means "judge it now".
 */
export const AGENT_MESSAGE_PAYER_TEAM_FIELD = "payerTeamId" as const;

/**
 * The immutable `RouteDecisionV1` this turn was admitted with.
 *
 * #1797 asks for it "on the message before enqueue", and until now only
 * schedules had one: a chat turn recorded requested/effective provenance —
 * enough to DISPLAY what was asked against what ran — but nothing a replay
 * could revalidate or refuse. `agent_messages.content` is unconstrained JSONB
 * and a message row exists by enqueue time, which is exactly the storage
 * migration 245 says a schedule could not use because no row existed yet.
 *
 * Stored in the serializer's own wire shape rather than the camelCase domain
 * object, so the context round-trips losslessly: every path that reads a
 * context and writes it back (see `agent-worker.ts`'s queued follow-up) copies
 * the decision verbatim instead of reshaping it into something
 * `parseStoredRouteDecision` would then reject.
 */
export const AGENT_MESSAGE_ROUTE_DECISION_FIELD = "routeDecision" as const;

export interface AgentMessageExecutionContext {
  provider: AgentProviderId;
  model?: string;
  /** Original Studio selection; absent on transcripts written before Cursor-first provenance. */
  [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]?: AgentProviderId;
  [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]?: string;
  /** Machine-readable execution policy result; optional for backward compatibility. */
  [AGENT_MESSAGE_ROUTING_REASON_FIELD]?: string;
  /**
   * Which account paid for this turn, recorded at admission. Absent on rows
   * written before charged identity was durable — absent means "not recorded",
   * never "Studio paid", because guessing the payer from the model id reports
   * Studio for every personally-funded turn.
   */
  [AGENT_MESSAGE_BILLING_IDENTITY_FIELD]?: BillingIdentity;
  /**
   * The route this turn was admitted with, as stored. Absent on transcripts
   * written before the decision was durable on a message; absent means "not
   * recorded", and a replay of such a turn resolves as it did before.
   */
  [AGENT_MESSAGE_ROUTE_DECISION_FIELD]?: StoredRouteDecisionV1;
  imageModel?: string;
  videoModel?: string;
  reasoningEffort?: AgentReasoningEffort;
  /** Server-owned media funding authority recorded only after quota admission. */
  studioMediaPolicy?: StudioMediaPolicy;
  [AGENT_MESSAGE_PAYER_TEAM_FIELD]?: string;
  [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]?: boolean;
}

const REASONING_EFFORTS = new Set<AgentReasoningEffort>(["low", "medium", "high", "xhigh"]);
const BILLING_IDENTITIES = new Set<BillingIdentity>(["studio_native_key", "cursor_team", "personal_subscription"]);
const AGENT_PROVIDERS = new Set<AgentProviderId>(["claude", "codex", "opencode", "cursor"]);
const INVALID_CONTEXT_MESSAGE = "invalid persisted agent message execution context";
export const MAX_AGENT_MODEL_ID_LENGTH = 128;
const AGENT_MODEL_ID_PATTERN = /^[a-zA-Z0-9._:/[\]-]+$/;

export function isValidAgentModelId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_AGENT_MODEL_ID_LENGTH &&
    AGENT_MODEL_ID_PATTERN.test(value)
  );
}

function isOptionalAgentModelId(value: unknown): value is string | undefined {
  return value === undefined || isValidAgentModelId(value);
}

function isOptionalAgentProvider(value: unknown): value is AgentProviderId | undefined {
  return value === undefined || (typeof value === "string" && AGENT_PROVIDERS.has(value as AgentProviderId));
}

function isOptionalRoutingReason(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 64);
}

function isOptionalTeamId(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && isValidUUID(value));
}

function isOptionalBillingIdentity(value: unknown): value is BillingIdentity | undefined {
  return value === undefined || (typeof value === "string" && BILLING_IDENTITIES.has(value as BillingIdentity));
}

/**
 * A stored decision is validated by the one parser allowed to read one.
 *
 * Reusing `parseStoredRouteDecision` rather than restating its shape is the
 * point: it fails CLOSED on anything present-but-malformed, so a corrupted
 * decision cannot be silently downgraded into "no decision recorded" and
 * re-resolved into a different route. Only its verdict is used — the value
 * itself is carried through unchanged.
 */
function isOptionalStoredRouteDecision(value: unknown): value is StoredRouteDecisionV1 | undefined {
  if (value === undefined) return true;
  try {
    return parseStoredRouteDecision(value) !== null;
  } catch {
    return false;
  }
}

/** The decision a stored execution context was admitted with, parsed, or null when it has none. */
export function agentMessageRouteDecision(context: AgentMessageExecutionContext | undefined): RouteDecisionV1 | null {
  return parseStoredRouteDecision(context?.[AGENT_MESSAGE_ROUTE_DECISION_FIELD] ?? null);
}

function isOptionalReasoningEffort(value: unknown): value is AgentReasoningEffort | undefined {
  return value === undefined || (typeof value === "string" && REASONING_EFFORTS.has(value as AgentReasoningEffort));
}

export function isOptionalStudioMediaPolicy(value: unknown): value is StudioMediaPolicy | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const policy = value as Record<string, unknown>;
  return Object.keys(policy).length === 1 && policy.kind === STUDIO_MEDIA_POLICY_STANDARD.kind;
}

export function parseStudioMediaPolicy(value: unknown): StudioMediaPolicy | undefined {
  if (!isOptionalStudioMediaPolicy(value)) throw new Error(INVALID_CONTEXT_MESSAGE);
  return value === undefined ? undefined : STUDIO_MEDIA_POLICY_STANDARD;
}

function hasValidExecutionContextProperties(context: Record<string, unknown>): boolean {
  return [
    isOptionalAgentProvider(context.provider) && context.provider !== undefined,
    isOptionalAgentModelId(context.model),
    isOptionalAgentProvider(context[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]),
    isOptionalAgentModelId(context[AGENT_MESSAGE_REQUESTED_MODEL_FIELD]),
    isOptionalRoutingReason(context[AGENT_MESSAGE_ROUTING_REASON_FIELD]),
    isOptionalAgentModelId(context.imageModel),
    isOptionalAgentModelId(context.videoModel),
    context[AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD] === undefined ||
      typeof context[AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD] === "boolean",
    isOptionalReasoningEffort(context.reasoningEffort),
    isOptionalStudioMediaPolicy(context.studioMediaPolicy),
    isOptionalBillingIdentity(context[AGENT_MESSAGE_BILLING_IDENTITY_FIELD]),
    isOptionalTeamId(context[AGENT_MESSAGE_PAYER_TEAM_FIELD]),
    isOptionalStoredRouteDecision(context[AGENT_MESSAGE_ROUTE_DECISION_FIELD]),
  ].every(Boolean);
}

export function parseAgentMessageExecutionContext(
  message: Record<string, unknown>,
): AgentMessageExecutionContext | undefined {
  const raw = message[AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD];
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(INVALID_CONTEXT_MESSAGE);
  const context = raw as Record<string, unknown>;
  if (!hasValidExecutionContextProperties(context)) throw new Error(INVALID_CONTEXT_MESSAGE);
  return {
    provider: context.provider as AgentProviderId,
    ...(typeof context.model === "string" ? { model: context.model } : {}),
    ...(typeof context[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD] === "string"
      ? { [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: context[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD] as AgentProviderId }
      : {}),
    ...(typeof context[AGENT_MESSAGE_REQUESTED_MODEL_FIELD] === "string"
      ? { [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]: context[AGENT_MESSAGE_REQUESTED_MODEL_FIELD] }
      : {}),
    ...(typeof context[AGENT_MESSAGE_ROUTING_REASON_FIELD] === "string"
      ? { [AGENT_MESSAGE_ROUTING_REASON_FIELD]: context[AGENT_MESSAGE_ROUTING_REASON_FIELD] }
      : {}),
    ...(typeof context.imageModel === "string" ? { imageModel: context.imageModel } : {}),
    ...(typeof context.videoModel === "string" ? { videoModel: context.videoModel } : {}),
    ...(typeof context[AGENT_MESSAGE_BILLING_IDENTITY_FIELD] === "string"
      ? { [AGENT_MESSAGE_BILLING_IDENTITY_FIELD]: context[AGENT_MESSAGE_BILLING_IDENTITY_FIELD] as BillingIdentity }
      : {}),
    // Copied verbatim after validation. `requireExactObject` already rejected
    // every key this shape does not declare, so passing it through is lossless
    // — and rebuilding it here would be a second serializer to keep in step.
    ...(context[AGENT_MESSAGE_ROUTE_DECISION_FIELD] !== undefined
      ? { [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: context[AGENT_MESSAGE_ROUTE_DECISION_FIELD] as StoredRouteDecisionV1 }
      : {}),
    ...(typeof context.reasoningEffort === "string"
      ? { reasoningEffort: context.reasoningEffort as AgentReasoningEffort }
      : {}),
    ...(context.studioMediaPolicy ? { studioMediaPolicy: parseStudioMediaPolicy(context.studioMediaPolicy) } : {}),
    ...(typeof context[AGENT_MESSAGE_PAYER_TEAM_FIELD] === "string"
      ? { [AGENT_MESSAGE_PAYER_TEAM_FIELD]: context[AGENT_MESSAGE_PAYER_TEAM_FIELD] }
      : {}),
    ...(typeof context[AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD] === "boolean"
      ? {
          [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: context[AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD],
        }
      : {}),
  };
}

/**
 * Project a stored execution context onto the wire as a requested/effective
 * pair.
 *
 * Both the SSE envelope and the REST transcript call this, so the two surfaces
 * cannot disagree about what a stored route means. It reads through
 * `parseAgentMessageExecutionContext` rather than touching the JSONB directly,
 * so an unreadable context degrades this one field instead of dropping the
 * message the user wrote.
 */
export function toAgentMessageRouteProvenance(
  content: Record<string, unknown>,
): AgentMessageRouteProvenance | undefined {
  let context: AgentMessageExecutionContext | undefined;
  try {
    context = parseAgentMessageExecutionContext(content);
  } catch {
    return undefined;
  }
  if (!context) return undefined;
  const requestedProvider = context[AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD];
  const requestedModel = context[AGENT_MESSAGE_REQUESTED_MODEL_FIELD];
  const effectiveModel = context.model;
  // Both halves of the request, or nothing. A half-recorded request cannot be
  // completed from the effective side without inventing the missing half.
  if (!requestedProvider || !requestedModel || !effectiveModel) return undefined;
  return {
    requested_provider: requestedProvider,
    requested_model: requestedModel,
    effective_provider: context.provider,
    effective_model: effectiveModel,
    reasoning_effort: context.reasoningEffort ?? null,
    reason: context[AGENT_MESSAGE_ROUTING_REASON_FIELD] ?? null,
    billing_identity: context[AGENT_MESSAGE_BILLING_IDENTITY_FIELD] ?? null,
  };
}
