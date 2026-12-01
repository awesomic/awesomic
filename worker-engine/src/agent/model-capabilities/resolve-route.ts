/**
 * The one pure function that turns a Studio selection into exactly one
 * immutable decision or one typed refusal. No I/O, no configuration reads, no
 * runtime probing: callers gather dynamic facts themselves and pass them in, so
 * chat, schedules, retries, and Fusion all reach the same verdict from the same
 * inputs.
 *
 * Two rules shape everything here:
 *
 * 1. A missing fact is never an implicit pass. If the caller does not assert a
 *    capability, the route is refused rather than attempted.
 * 2. A refusal carries no effective selection. There is no shape in this module
 *    that can express "refused, but ran something else anyway".
 */

import { createHash } from "node:crypto";
import {
  acceptsRequestedEffort,
  CATALOG_REVISION,
  type CapabilityRow,
  capabilityRow,
  effectiveEffortFor,
} from "./catalog.ts";
import { alternativeClaim, EVIDENCE_REVISION, evidenceRefusal, evidenceStateFor } from "./evidence.ts";
import type {
  AgentProviderId,
  EffectiveEffort,
  Equivalence,
  RouteDecisionV1,
  RouteRefusalReason,
  RouteRefusalV1,
  RouteRequirements,
  RouteResolutionV1,
  RouteSuccessReason,
  RuntimeKind,
  StudioEffort,
  ToolCapability,
} from "./types.ts";

/** Dynamic facts the caller probed. Every field is required — an absent fact is not a pass. */
export interface RouteFacts {
  providerEnabled: boolean;
  authAvailable: boolean;
  runtime: RuntimeKind;
  /** Whether the chosen runtime can carry Studio's server-derived filesystem authority. */
  filesystemAuthority: boolean;
  /** Studio tool surfaces this runtime can actually expose. */
  availableTools: readonly ToolCapability[];
}

export interface ResolveRouteInput {
  provider: AgentProviderId;
  model: string;
  /** null = the caller omitted an effort. It is resolved explicitly, never assumed. */
  effort: StudioEffort | null;
  /**
   * A catalog id the caller proposes to execute INSTEAD of the requested model
   * (transparent Cursor routing). Omit for a plain native selection.
   */
  alternativeId?: string | null;
  facts: RouteFacts;
}

/**
 * Domain separator for routeId inputs. `|` cannot appear in a Studio model id
 * (see message-execution-context.ts AGENT_MODEL_ID_PATTERN), so no two distinct
 * tuples can collide by rearranging their parts.
 */
const ROUTE_ID_SEPARATOR = "|";

function routeId(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join(ROUTE_ID_SEPARATOR)).digest("hex").slice(0, 32);
}

function refuse(input: ResolveRouteInput, reason: RouteRefusalReason): RouteRefusalV1 {
  return {
    outcome: "refused",
    routeId: routeId([input.provider, input.model, input.effort ?? "", reason, CATALOG_REVISION, EVIDENCE_REVISION]),
    requested: { provider: input.provider, model: input.model, effort: input.effort },
    equivalence: "unsupported",
    reason,
    catalogRevision: CATALOG_REVISION,
    evidenceRevision: EVIDENCE_REVISION,
  };
}

/** Refuse unless the runtime can actually deliver everything the row needs. */
function capabilityRefusal(row: CapabilityRow, facts: RouteFacts): RouteRefusalReason | null {
  if (!facts.providerEnabled) return "provider_unavailable";
  if (!facts.authAvailable) return "auth_unavailable";
  if (row.requiresIsolatedRuntime && facts.runtime !== "isolated_sandbox") return "runtime_capability_missing";
  // Studio's filesystem policy is server-derived. A route that cannot carry it
  // fails closed here rather than running unconfined.
  if (!facts.filesystemAuthority) return "filesystem_confinement_unavailable";
  const available = new Set(facts.availableTools);
  if (!row.tools.every((tool) => available.has(tool))) return "mcp_tool_missing";
  if (row.contextTokens === null) return "context_unknown";
  return null;
}

function requirementsFor(row: CapabilityRow, facts: RouteFacts, contextTokens: number): RouteRequirements {
  return {
    runtime: facts.runtime,
    harness: row.harness,
    filesystemAuthority: facts.filesystemAuthority,
    tools: row.tools,
    contextTokens,
    billingIdentity: row.billingIdentity,
    resume: row.resume,
  };
}

function decide(
  input: ResolveRouteInput,
  row: CapabilityRow,
  effective: EffectiveEffort,
  equivalence: Equivalence,
  reason: RouteSuccessReason,
  contextTokens: number,
): RouteDecisionV1 {
  return {
    outcome: "decided",
    routeId: routeId([
      input.provider,
      input.model,
      input.effort ?? "",
      row.provider,
      row.token,
      String(effective),
      reason,
      CATALOG_REVISION,
      EVIDENCE_REVISION,
      // The id has to cover everything `requirementsFor` persists, or two
      // materially different decisions share one identity. The row-derived
      // requirements (harness, tools, billing identity, resume) are functions
      // of `row.token`, which is already hashed above. The fact-derived ones
      // are not: the same model resolves on `host` and on `isolated_sandbox`,
      // with or without filesystem authority, and at different context sizes.
      input.facts.runtime,
      String(input.facts.filesystemAuthority),
      String(contextTokens),
    ]),
    requested: { provider: input.provider, model: input.model, effort: input.effort },
    effective: { provider: row.provider, token: row.token, effort: effective },
    equivalence,
    selectionKind: row.selectionKind,
    reason,
    evidenceRevision: EVIDENCE_REVISION,
    requirements: requirementsFor(row, input.facts, contextTokens),
  };
}

/**
 * Resolve one selection. Returns a decision or a refusal — never both, never a
 * substitution.
 */
export function resolveRoute(input: ResolveRouteInput): RouteResolutionV1 {
  const requestedRow = capabilityRow(input.model);
  if (!requestedRow || requestedRow.provider !== input.provider) return refuse(input, "model_unavailable");
  // An effort the row cannot express is rejected before anything else looks at
  // it, so it can never be quietly dropped further down the path.
  if (!acceptsRequestedEffort(requestedRow, input.effort)) return refuse(input, "unsupported_effort");

  if (input.alternativeId) {
    const alternativeRow = capabilityRow(input.alternativeId);
    if (!alternativeRow) return refuse(input, "inventory_unknown");
    const claim = alternativeClaim(alternativeRow.id);
    // A claim for a DIFFERENT native model is not this pair's evidence at all.
    if (!claim || claim.nativeId !== requestedRow.id) return refuse(input, "no_exact_equivalent");
    // Inventory proves the token exists. It does not prove the model or the
    // reasoning policy behind it, so it cannot produce an `exact` route.
    // `evidenceRefusal` says WHICH way the claim falls short — unproven, cited
    // against an inventory the catalog no longer pins, or citing one it cannot
    // identify — instead of flattening all three onto `no_exact_equivalent`.
    const evidenceGap = evidenceRefusal(claim);
    if (evidenceGap) return refuse(input, evidenceGap);
    // Belt and braces: the grader's `null` and `exact_proven` are the same
    // condition today, and this keeps them from drifting apart silently.
    if (evidenceStateFor(claim) !== "exact_proven") return refuse(input, "no_exact_equivalent");
    const nativeEffort = effectiveEffortFor(requestedRow, input.effort);
    const alternativeEffort = effectiveEffortFor(alternativeRow, null);
    if (nativeEffort !== alternativeEffort) return refuse(input, "unsupported_effort");
    const capability = capabilityRefusal(alternativeRow, input.facts);
    if (capability) return refuse(input, capability);
    if (alternativeRow.contextTokens === null) return refuse(input, "context_unknown");
    return decide(input, alternativeRow, alternativeEffort, "exact", "exact_equivalent", alternativeRow.contextTokens);
  }

  const capability = capabilityRefusal(requestedRow, input.facts);
  if (capability) return refuse(input, capability);
  if (requestedRow.contextTokens === null) return refuse(input, "context_unknown");
  const effective = effectiveEffortFor(requestedRow, input.effort);
  const fixed = requestedRow.effort.fixed !== null;
  return decide(
    input,
    requestedRow,
    effective,
    fixed ? "fixed_policy" : "exact",
    fixed ? "fixed_policy" : "native_exact",
    requestedRow.contextTokens,
  );
}

/** Why a Cursor token can or cannot stand in for the requested native tier. */
export interface CursorEffortEquivalence {
  /** true only when the Cursor token runs the exact tier the native selection would run. */
  expressible: boolean;
  requestedEffort: StudioEffort | null;
  /** The tier the native selection actually runs at, with an omitted effort resolved explicitly. */
  nativeEffort: EffectiveEffort;
  /** The tier the Cursor token encodes. */
  alternativeEffort: EffectiveEffort;
  reason: "exact_equivalent" | "unsupported_effort" | "model_unavailable";
}

/**
 * The narrow seam the Cursor-first router consumes today.
 *
 * `providers/cursor/routing.ts` used to answer this question with a single
 * comparison — "is the requested effort High, or absent?" — on the assumption
 * that an absent effort "preserves the existing high default". No such default
 * exists at any adapter (see catalog.ts). The assumption held only because the
 * chat picker and the scheduler both fill in "high" before the request is
 * built, and it failed exactly where they do not: an API caller who omits
 * `reasoning_effort` for Kimi K3, whose real tier is a pinned xhigh, was routed
 * onto `cursor/kimi-k3-high` — a silent max→high downgrade.
 *
 * Resolving both sides through the catalog removes the assumption entirely.
 */
export function resolveCursorEffortEquivalence(input: {
  nativeModel: string;
  alternativeModel: string;
  requestedEffort: StudioEffort | null;
}): CursorEffortEquivalence {
  const nativeRow = capabilityRow(input.nativeModel);
  const alternativeRow = capabilityRow(input.alternativeModel);
  if (!nativeRow || !alternativeRow) {
    return {
      expressible: false,
      requestedEffort: input.requestedEffort,
      nativeEffort: null,
      alternativeEffort: null,
      reason: "model_unavailable",
    };
  }
  const nativeEffort = effectiveEffortFor(nativeRow, input.requestedEffort);
  const alternativeEffort = effectiveEffortFor(alternativeRow, null);
  const accepted = acceptsRequestedEffort(nativeRow, input.requestedEffort);
  const expressible = accepted && nativeEffort === alternativeEffort;
  return {
    expressible,
    requestedEffort: input.requestedEffort,
    nativeEffort,
    alternativeEffort,
    reason: expressible ? "exact_equivalent" : "unsupported_effort",
  };
}
