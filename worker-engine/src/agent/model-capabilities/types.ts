/**
 * Closed contract types for Studio's provider / model / reasoning routing.
 *
 * Routing truth used to be split across independent hand-maintained sources (UI
 * picker, API validation, Cursor maps, scheduler defaults, pricing aliases,
 * compaction windows). Each could disagree with the others, and a disagreement
 * showed up as a SILENT change of model or reasoning tier rather than an error.
 *
 * This module owns the vocabulary instead. Every concept a routing decision
 * needs is a closed union here, so an unhandled case is a type error rather
 * than an undeclared default. Nothing in this directory performs I/O, reads
 * configuration, or depends on runtime state: a decision is a pure function of
 * the catalog, the recorded evidence, and the caller's request.
 */

import type { AgentProviderId } from "@/shared/types/events.ts";

export type { AgentProviderId };

/** The reasoning tiers Studio itself exposes. Provider-native tier names are never used as Studio values. */
export const STUDIO_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type StudioEffort = (typeof STUDIO_EFFORTS)[number];

/**
 * How faithfully an execution row reproduces the requested Studio selection.
 *
 * - `exact` — proven identical model and reasoning semantics (see evidence.ts).
 * - `fixed_policy` — Studio deliberately pins one tier for this model.
 * - `approximate` — explicit opt-in only; provider or tier may differ. Typed
 *   here so the state cannot be invented ad hoc later, but never transparent.
 * - `unsupported` — no admissible execution row.
 */
export type Equivalence = "exact" | "approximate" | "fixed_policy" | "unsupported";

/**
 * `pinned` — the user chose this exact model.
 * `optimization` — the user chose a router (Cursor Router/Auto) that picks a
 * model for cost or latency. An optimization is NOT model equivalence and must
 * never be labelled with a native model or effort.
 */
export type SelectionKind = "pinned" | "optimization";

/** Where the turn executes. Runtime acquisition failure is a lifecycle fact, never an equivalence fact. */
export type RuntimeKind = "host" | "isolated_sandbox";

/** The agent harness wrapped around the model. Same model + different harness is not the same product. */
export type HarnessKind = "claude_code" | "codex_cli" | "opencode_cli" | "cursor_agent";

/** Studio tool surfaces a route must be able to expose. */
export type ToolCapability =
  | "workspace_files"
  | "browser_mcp"
  | "studio_docs_mcp"
  | "media_mcp"
  | "quality_mcp"
  | "schedule_mcp";

/** Which account pays, and therefore which ledger the turn lands on. */
export type BillingIdentity = "studio_native_key" | "cursor_team" | "personal_subscription";

/**
 * How a reasoning tier physically reaches the provider.
 *
 * `token_encoded` is the important one: the tier is baked into the model token
 * (`cursor/claude-fable-5-high`) and there is no separate argument. A row with
 * `token_encoded` or `none` must never be handed a Studio effort to "pass
 * through" — there is nowhere for it to go, and accepting one silently drops it.
 */
export type EffortExpression = "sdk_field" | "sdk_thinking_budget" | "cli_flag" | "token_encoded" | "none";

/** Whether a follow-up turn can continue the same provider-side thread. */
export type ResumeBehaviour = "same_thread" | "fresh_fallback" | "unsupported";

/** The tier a route actually runs at. `provider_managed` = the provider owns it and Studio does not set it. */
export type EffectiveEffort = StudioEffort | "provider_managed" | null;

/** Reasons a route was admitted. */
export const ROUTE_SUCCESS_REASONS = [
  "native_exact",
  "exact_equivalent",
  "explicit_binding",
  "fixed_policy",
  "approximate_opt_in",
  "explicit_router",
] as const;
export type RouteSuccessReason = (typeof ROUTE_SUCCESS_REASONS)[number];

/**
 * Reasons a route was refused. Every one of these means NOTHING was sent to a
 * provider. They are grouped only for readability; the union is flat and closed.
 */
export const ROUTE_REFUSAL_REASONS = [
  // equivalence
  "no_exact_equivalent",
  "unsupported_effort",
  // evidence
  "inventory_stale",
  "inventory_unknown",
  "evidence_expired",
  // availability
  "provider_unavailable",
  "model_unavailable",
  "auth_unavailable",
  // capability
  "runtime_capability_missing",
  "mcp_tool_missing",
  "filesystem_confinement_unavailable",
  "context_unknown",
  "billing_unknown",
  // integrity — the stored record does not describe the turn about to run
  "route_receipt_mismatch",
] as const;
export type RouteRefusalReason = (typeof ROUTE_REFUSAL_REASONS)[number];

export type RouteReason = RouteSuccessReason | RouteRefusalReason;

/**
 * Runtime lifecycle outcomes. Deliberately a SEPARATE enum from RouteReason.
 *
 * The August Fable High incident failed during Vercel Sandbox acquisition,
 * before Cursor ever executed. Folding that into a route reason would read as
 * evidence about model equivalence, which it is not. A lifecycle failure keys
 * off the routeId, retains the route, and never authorises a substitution.
 */
export const SANDBOX_LIFECYCLE_REASONS = [
  "route_accepted",
  "runtime_acquired",
  "provider_execution_started",
  "sandbox_acquire_failure",
  "sandbox_acquire_indeterminate",
  "sandbox_cancelled",
  "sandbox_cleanup_settled",
  // Terminal cleanup ran but did not fully settle: a release, revocation,
  // quarantine, or credential teardown failed and the turn's resources may
  // outlive it. Separate from `sandbox_cleanup_settled` because a single word
  // covering both would assert the good outcome on the bad path.
  "sandbox_cleanup_unsettled",
] as const;
export type SandboxLifecycleReason = (typeof SANDBOX_LIFECYCLE_REASONS)[number];

/** Everything a route must be able to deliver before it is admitted. */
export interface RouteRequirements {
  runtime: RuntimeKind;
  harness: HarnessKind;
  filesystemAuthority: boolean;
  tools: readonly ToolCapability[];
  contextTokens: number;
  billingIdentity: BillingIdentity;
  resume: ResumeBehaviour;
}

/** The Studio selection exactly as the caller expressed it. `effort: null` means the caller omitted one. */
export interface RequestedSelection {
  provider: AgentProviderId;
  model: string;
  effort: StudioEffort | null;
}

/** The provider/token/tier that will actually run. */
export interface EffectiveSelection {
  provider: AgentProviderId;
  token: string;
  effort: EffectiveEffort;
}

/**
 * One immutable routing decision. Persisted before enqueue and replayed
 * verbatim on retry, reload, resume, and scheduled execution — never recomputed
 * into a different route.
 */
export interface RouteDecisionV1 {
  outcome: "decided";
  routeId: string;
  requested: RequestedSelection;
  effective: EffectiveSelection;
  equivalence: Equivalence;
  selectionKind: SelectionKind;
  reason: RouteSuccessReason;
  /**
   * No `catalogRevision`. It was recorded and never read, and the one check it
   * could have served — "did the catalog move under this decision?" — is
   * answered better by comparing the decision against its OWN rows
   * (`catalog-agreement.ts`): that is scoped to the affected route, as the
   * issue requires, where a global revision would invalidate every decision on
   * any row edit. Using it as a short-circuit was worse still: equality proves
   * the catalog did not change, never that the stored JSONB came from it, so a
   * structurally valid mutation at the current revision skipped every check.
   */
  evidenceRevision: string;
  requirements: RouteRequirements;
}

/**
 * A typed refusal. It carries the requested tuple so the UI can say what was
 * asked for, and deliberately carries NO effective selection: a refusal must
 * never be readable as "we ran something else instead".
 */
export interface RouteRefusalV1 {
  outcome: "refused";
  routeId: string;
  requested: RequestedSelection;
  equivalence: "unsupported";
  reason: RouteRefusalReason;
  catalogRevision: string;
  evidenceRevision: string;
}

export type RouteResolutionV1 = RouteDecisionV1 | RouteRefusalV1;
