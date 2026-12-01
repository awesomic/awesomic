import type { AgentRouteProvenance } from "../api/agent-session";
import { runtimeModelLabel } from "./runtime-model-label";

/**
 * Turn a stored route into the sentence a user needs.
 *
 * Deliberately returns `null` when the requested route is the one that ran: the
 * assistant row above already names the effective model, so repeating it adds
 * noise and no information. The pair is on the wire either way — this decides
 * only whether it is worth saying out loud.
 */
export interface RouteSubstitutionCopy {
  requestedLabel: string;
  effectiveLabel: string;
  effortLabel: string | null;
  reasonLabel: string | null;
  /** Who paid. `null` on a row written before charged identity was durable. */
  billingLabel: string | null;
}

/**
 * Two closed sets reach this field today: `CursorExecutionRouteReason`, which
 * is what the live dispatch path persists, and `ROUTE_SUCCESS_REASONS` from the
 * capability contract, which will once `resolveRoute` owns dispatch. Both are
 * mapped so the transition does not blank the line, and any value neither set
 * covers is shown as itself rather than dropped.
 */
const REASON_COPY: Readonly<Record<string, string>> = {
  // agent/providers/cursor/routing.ts — CursorExecutionRouteReason
  cursor: "Cursor equivalent",
  cursor_operational_fallback: "Cursor unavailable, ran native",
  cursor_suppressed: "Cursor paused, ran native",
  cursor_unavailable: "Cursor unavailable, ran native",
  cursor_budget_exhausted: "Cursor budget spent, ran native",
  personal_subscription: "Your own provider subscription",
  native_media: "Native — media work",
  attachment_delivery_unproven: "Native — attachment delivery unproven",
  model_unmapped: "No Cursor equivalent",
  no_verified_equivalent: "No verified Cursor equivalent",
  // agent/model-capabilities/types.ts — ROUTE_SUCCESS_REASONS
  native_exact: "Native exact",
  exact_equivalent: "Exact equivalent",
  explicit_binding: "Explicit binding",
  fixed_policy: "Fixed policy",
  approximate_opt_in: "Approximate route",
  explicit_router: "Router selection",
};

/**
 * agent/model-capabilities/types.ts — BillingIdentity.
 *
 * Named from the payer's point of view, not the vendor's: a user reading a turn
 * that ran somewhere they did not choose needs to know whose money moved.
 */
const BILLING_COPY: Readonly<Record<string, string>> = {
  studio_native_key: "Charged to Awesomic",
  // Studio bills a Cursor-routed turn to the person's balance like any other
  // turn (worker queue/root-parser-token-charging.ts); the Cursor plan is
  // Studio's own vendor account, not the payer.
  cursor_team: "Charged to Awesomic",
  personal_subscription: "Charged to your own subscription",
};

const EFFORT_COPY: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Max",
};

export function describeRouteSubstitution(route: AgentRouteProvenance): RouteSubstitutionCopy | null {
  const substituted =
    route.requestedProvider !== route.effectiveProvider || route.requestedModel !== route.effectiveModel;
  if (!substituted) return null;

  return {
    // `runtimeModelLabel` renders an id the catalog does not know as itself.
    // That is the point: a raw id cannot mislead, a confident wrong name can.
    requestedLabel: runtimeModelLabel(route.requestedModel),
    effectiveLabel: runtimeModelLabel(route.effectiveModel),
    effortLabel: route.reasoningEffort ? (EFFORT_COPY[route.reasoningEffort] ?? route.reasoningEffort) : null,
    reasonLabel: route.reason ? (REASON_COPY[route.reason] ?? route.reason) : null,
    billingLabel: route.billingIdentity ? (BILLING_COPY[route.billingIdentity] ?? route.billingIdentity) : null,
  };
}
