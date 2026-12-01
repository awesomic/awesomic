/**
 * Storage shape for an immutable routing decision, and the only parser allowed
 * to read one back.
 *
 * The parser deliberately does NOT behave like
 * `parseAgentMessageExecutionContext`, which rebuilds its result from an
 * allowlist and therefore silently discards any key it does not recognise. That
 * is survivable for advisory context; it is not survivable for a decision whose
 * whole purpose is to be replayed unchanged. A decision that cannot be read
 * back exactly is treated as absent-or-invalid, never as a partial decision:
 *
 * - `undefined` / `null` column  → `null` (a legacy row; the caller resolves as
 *   it did before the contract existed).
 * - a present but malformed value → throws. Failing closed keeps a corrupted
 *   decision from being "repaired" into a different route than the user chose.
 *
 * Wire form is snake_case because it crosses the database boundary.
 */

import {
  type AgentProviderId,
  type BillingIdentity,
  type EffectiveEffort,
  type Equivalence,
  type HarnessKind,
  type ResumeBehaviour,
  ROUTE_SUCCESS_REASONS,
  type RouteDecisionV1,
  type RouteSuccessReason,
  type RuntimeKind,
  type SelectionKind,
  STUDIO_EFFORTS,
  type StudioEffort,
  type ToolCapability,
} from "./types.ts";

export const SCHEDULE_ROUTE_DECISION_COLUMN = "route_decision" as const;

/**
 * The same column name on `scheduled_run_executions`, and deliberately a
 * separate constant: the schedule's decision is the current intent and the
 * execution's is the frozen one a single reserved fire replays. They are two
 * contracts that happen to share a spelling, and only one of them is what the
 * worker may revalidate against.
 */
export const EXECUTION_ROUTE_DECISION_COLUMN = "route_decision" as const;

const INVALID = "invalid persisted route decision";

const PROVIDERS = new Set<AgentProviderId>(["claude", "codex", "opencode", "cursor"]);
const EFFORTS = new Set<string>(STUDIO_EFFORTS);
const SUCCESS_REASONS = new Set<string>(ROUTE_SUCCESS_REASONS);
const EQUIVALENCES = new Set<Equivalence>(["exact", "approximate", "fixed_policy", "unsupported"]);
const SELECTION_KINDS = new Set<SelectionKind>(["pinned", "optimization"]);
const RUNTIMES = new Set<RuntimeKind>(["host", "isolated_sandbox"]);
const HARNESSES = new Set<HarnessKind>(["claude_code", "codex_cli", "opencode_cli", "cursor_agent"]);
const RESUMES = new Set<ResumeBehaviour>(["same_thread", "fresh_fallback", "unsupported"]);
const BILLING = new Set<BillingIdentity>(["studio_native_key", "cursor_team", "personal_subscription"]);
const TOOLS = new Set<ToolCapability>([
  "workspace_files",
  "browser_mcp",
  "studio_docs_mcp",
  "media_mcp",
  "quality_mcp",
  "schedule_mcp",
]);

/**
 * The persisted JSON shape. Snake_case: this crosses the database boundary.
 *
 * Version 2 retired `catalog_revision`. Version 1 rows are still read — they
 * exist in `scheduled_runs` and `scheduled_run_executions` — and the retired key
 * is dropped BY NAME below, not by the silent allowlist this module's header
 * rules out. Nothing about the route itself changed, so a v1 row replays as the
 * same decision it always was.
 */
export interface StoredRouteDecisionV1 {
  version: 2;
  route_id: string;
  requested: { provider: string; model: string; effort: string | null };
  effective: { provider: string; token: string; effort: string | null };
  equivalence: string;
  selection_kind: string;
  reason: string;
  evidence_revision: string;
  requirements: {
    runtime: string;
    harness: string;
    filesystem_authority: boolean;
    tools: readonly string[];
    context_tokens: number;
    billing_identity: string;
    resume: string;
  };
}

/** Serialize a decision for storage. The inverse of `parseStoredRouteDecision`. */
export function serializeRouteDecision(decision: RouteDecisionV1): StoredRouteDecisionV1 {
  return {
    version: 2,
    route_id: decision.routeId,
    requested: {
      provider: decision.requested.provider,
      model: decision.requested.model,
      effort: decision.requested.effort,
    },
    effective: {
      provider: decision.effective.provider,
      token: decision.effective.token,
      effort: decision.effective.effort,
    },
    equivalence: decision.equivalence,
    selection_kind: decision.selectionKind,
    reason: decision.reason,
    evidence_revision: decision.evidenceRevision,
    requirements: {
      runtime: decision.requirements.runtime,
      harness: decision.requirements.harness,
      filesystem_authority: decision.requirements.filesystemAuthority,
      tools: decision.requirements.tools,
      context_tokens: decision.requirements.contextTokens,
      billing_identity: decision.requirements.billingIdentity,
      resume: decision.requirements.resume,
    },
  };
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(INVALID);
  return value as Record<string, unknown>;
}

/**
 * The exact keys `serializeRouteDecision` writes at each level. Reading is the
 * inverse of writing, so anything outside these sets did not come from this
 * serializer.
 */
const DECISION_KEYS = new Set([
  "version",
  "route_id",
  "requested",
  "effective",
  "equivalence",
  "selection_kind",
  "reason",
  "evidence_revision",
  "requirements",
]);

/**
 * The one key version 1 carried that version 2 does not.
 *
 * Named rather than tolerated. `requireExactObject` rejects anything it cannot
 * account for, which is the whole point — so a retired key has to be admitted
 * deliberately, for the one version that wrote it, and discarded. Any OTHER
 * unexpected key still fails closed, at either version.
 */
const RETIRED_V1_KEYS = new Set(["catalog_revision"]);
const V1_DECISION_KEYS = new Set([...DECISION_KEYS, ...RETIRED_V1_KEYS]);
const REQUESTED_KEYS = new Set(["provider", "model", "effort"]);
const EFFECTIVE_KEYS = new Set(["provider", "token", "effort"]);
const REQUIREMENTS_KEYS = new Set([
  "runtime",
  "harness",
  "filesystem_authority",
  "tools",
  "context_tokens",
  "billing_identity",
  "resume",
]);

/**
 * Reject a stored object carrying any key this parser does not read.
 *
 * Ignoring an unknown key is the allowlist behaviour the module header
 * explicitly rules out. A decision exists to be replayed unchanged, so a value
 * this parser cannot fully account for is not a decision with an extra note
 * attached — it is a decision from a shape this code does not understand, and
 * reading it as if the extra key were absent silently changes what the user
 * chose. That is the exact substitution the contract exists to prevent, so it
 * fails closed like every other malformed read.
 */
function requireExactObject(value: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  const object = requireObject(value);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) throw new Error(INVALID);
  }
  return object;
}

function requireString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(INVALID);
  return value;
}

function requireMember<T extends string>(value: unknown, allowed: ReadonlySet<string>): T {
  const text = requireString(value);
  if (!allowed.has(text)) throw new Error(INVALID);
  return text as T;
}

/** `null` is a real value here: the caller omitted an effort, or the row runs no explicit tier. */
function requireEffort(value: unknown): StudioEffort | null {
  if (value === null) return null;
  return requireMember<StudioEffort>(value, EFFORTS);
}

function requireEffectiveEffort(value: unknown): EffectiveEffort {
  if (value === null) return null;
  const text = requireString(value);
  if (text === "provider_managed") return "provider_managed";
  if (!EFFORTS.has(text)) throw new Error(INVALID);
  return text as StudioEffort;
}

/**
 * Read a decision back. Returns null only for a genuinely absent column;
 * anything present must parse completely or the read fails.
 */
export function parseStoredRouteDecision(raw: unknown): RouteDecisionV1 | null {
  if (raw === undefined || raw === null) return null;
  // JSONB values arrive already parsed from pg, but a text column or a
  // hand-written fixture can still deliver a string.
  const source = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  const version = requireObject(source).version;
  if (version !== 1 && version !== 2) throw new Error(INVALID);
  const stored = requireExactObject(source, version === 1 ? V1_DECISION_KEYS : DECISION_KEYS);

  const requested = requireExactObject(stored.requested, REQUESTED_KEYS);
  const effective = requireExactObject(stored.effective, EFFECTIVE_KEYS);
  const requirements = requireExactObject(stored.requirements, REQUIREMENTS_KEYS);

  const tools = requirements.tools;
  if (!Array.isArray(tools)) throw new Error(INVALID);
  const parsedTools = tools.map((tool) => requireMember<ToolCapability>(tool, TOOLS));

  const contextTokens = requirements.context_tokens;
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    throw new Error(INVALID);
  }
  if (typeof requirements.filesystem_authority !== "boolean") throw new Error(INVALID);

  return {
    outcome: "decided",
    routeId: requireString(stored.route_id),
    requested: {
      provider: requireMember<AgentProviderId>(requested.provider, PROVIDERS),
      model: requireString(requested.model),
      effort: requireEffort(requested.effort),
    },
    effective: {
      provider: requireMember<AgentProviderId>(effective.provider, PROVIDERS),
      token: requireString(effective.token),
      effort: requireEffectiveEffort(effective.effort),
    },
    equivalence: requireMember<Equivalence>(stored.equivalence, EQUIVALENCES),
    selectionKind: requireMember<SelectionKind>(stored.selection_kind, SELECTION_KINDS),
    reason: requireMember<RouteSuccessReason>(stored.reason, SUCCESS_REASONS),
    evidenceRevision: requireString(stored.evidence_revision),
    requirements: {
      runtime: requireMember<RuntimeKind>(requirements.runtime, RUNTIMES),
      harness: requireMember<HarnessKind>(requirements.harness, HARNESSES),
      filesystemAuthority: requirements.filesystem_authority,
      tools: parsedTools,
      contextTokens,
      billingIdentity: requireMember<BillingIdentity>(requirements.billing_identity, BILLING),
      resume: requireMember<ResumeBehaviour>(requirements.resume, RESUMES),
    },
  };
}

/**
 * True when a stored decision still describes the selection a caller is about
 * to run. Retry, resume, and scheduled execution use this instead of resolving
 * a replacement: if the tuple no longer matches, the honest answer is to refuse,
 * not to quietly route somewhere else.
 */
export function decisionMatchesSelection(
  decision: RouteDecisionV1,
  selection: { provider: AgentProviderId; model: string; effort: StudioEffort | null },
): boolean {
  return (
    decision.requested.provider === selection.provider &&
    decision.requested.model === selection.model &&
    decision.requested.effort === selection.effort
  );
}
