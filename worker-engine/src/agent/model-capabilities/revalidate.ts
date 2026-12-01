/**
 * Revalidation — deliberately NOT re-resolution.
 *
 * `resolveRoute` answers "which route should this selection run?". It is the
 * right question exactly once, at the boundary that accepts the user's
 * selection. Asking it a second time at retry, resume, or a scheduled fire is
 * how a schedule silently changes model between two runs: the facts moved, the
 * resolver answered differently, and nothing told the user.
 *
 * This module asks the only question that is legitimate afterwards: **does the
 * decision that was already made still hold?** It has no shape that can express
 * "refused, but ran something else anyway" — a refusal here carries the
 * requested tuple and a reason, and no effective selection at all.
 *
 * The question has two halves, because a decision snapshots two kinds of thing:
 *
 * 1. **Dynamic facts** the caller probed — provider enablement, auth, runtime,
 *    filesystem authority, tools. Compared against the facts observed now.
 * 2. **Catalog facts** copied out of the row at resolution time — the token,
 *    the tier, the harness, the context window, the resume behaviour, the
 *    selection kind, the equivalence claim. Compared against the row the
 *    catalog offers now, in `catalog-agreement.ts`.
 *
 * Only the first half used to be checked, so a catalog edit moved the rules
 * under every stored decision and the decision fired regardless. Reading the
 * catalog to VERIFY is not resolving again: the agreement check's whole output
 * is a refusal reason or nothing, so it cannot name an alternative row and no
 * caller can obtain one from it. Looking for a replacement route is what stays
 * forbidden, not looking at all.
 *
 * Every check mirrors one in `resolveRoute`, and reuses its refusal vocabulary,
 * so a route that becomes unavailable reports the same reason whether it failed
 * at resolution or at revalidation.
 */

import { catalogAgreementRefusal } from "./catalog-agreement.ts";
import { EVIDENCE_REVISION } from "./evidence.ts";
import type { RouteFacts } from "./resolve-route.ts";
import type { RouteDecisionV1, RouteRefusalReason } from "./types.ts";

/**
 * The outcome of checking a stored decision against current facts.
 *
 * `unavailable` carries no `effective` selection on purpose: the type itself
 * makes a substituted route unrepresentable, so a caller cannot accidentally
 * fall back to "something close" after a failed revalidation.
 */
export type RouteRevalidationV1 =
  | { outcome: "admitted"; decision: RouteDecisionV1 }
  | {
      outcome: "unavailable";
      reason: RouteRefusalReason;
      /** The route id of the decision that no longer holds — for correlating logs and receipts. */
      routeId: string;
      requested: RouteDecisionV1["requested"];
    };

/**
 * Thrown instead of running something else.
 *
 * It carries the requested tuple and the typed reason and nothing that could be
 * mistaken for a route to execute, so the only thing a caller can do with it is
 * report it. Every throw site is before provider admission.
 */
export class RouteUnavailableError extends Error {
  readonly code = "ROUTE_UNAVAILABLE" as const;
  readonly reason: RouteRefusalReason;
  readonly routeId: string;
  readonly requested: RouteDecisionV1["requested"];

  constructor(result: Extract<RouteRevalidationV1, { outcome: "unavailable" }>) {
    super(
      `ROUTE_UNAVAILABLE: ${result.reason} for ${result.requested.provider}/${result.requested.model} (route ${result.routeId})`,
    );
    this.name = "RouteUnavailableError";
    this.reason = result.reason;
    this.routeId = result.routeId;
    this.requested = result.requested;
  }
}

function unavailable(decision: RouteDecisionV1, reason: RouteRefusalReason): RouteRevalidationV1 {
  return { outcome: "unavailable", reason, routeId: decision.routeId, requested: decision.requested };
}

/**
 * Check a decision that was already made against the facts observed now.
 *
 * The runtime rule deserves its own note. A decision records the runtime it was
 * admitted **for** in `requirements.runtime`. Only one direction of drift is a
 * capability loss: a decision admitted for an isolated sandbox that is now
 * asked to run on an unconfined host has lost the isolation it was admitted
 * with (`catalog.ts`: "Cursor routes cannot carry Studio filesystem authority
 * on an unconfined host runtime"). The other direction — admitted on a host,
 * now running in a sandbox — is strictly more confined, and every row that is
 * admissible on a host is admissible in a sandbox, so it is not a loss. This
 * reconstructs `capabilityRow.requiresIsolatedRuntime` conservatively from the
 * stored decision alone rather than asking the catalog which runtime the row
 * needs today — the runtime a decision was admitted FOR is a property of that
 * decision, not a lookup.
 */
export function revalidateRouteDecision(decision: RouteDecisionV1, facts: RouteFacts): RouteRevalidationV1 {
  if (!facts.providerEnabled) return unavailable(decision, "provider_unavailable");
  if (!facts.authAvailable) return unavailable(decision, "auth_unavailable");
  // Evidence is the one requirement a stored decision cannot re-check from its
  // own `requirements`, because it is not a fact about the runtime — it is a
  // fact about what the repository currently claims to have proven.
  //
  // Scoped on purpose. Only a decision that RESTS on an equivalence claim — one
  // whose effective provider differs from the requested one — was ever
  // justified by evidence. A native route is unaffected by an evidence edit,
  // and refusing it would be the blanket invalidation the issue explicitly
  // rules out: "Inventory change invalidates affected alternatives only."
  //
  // `EVIDENCE_REVISION` is content-derived (`EVIDENCE_RECORDS_DIGEST`), so this
  // fires exactly when a claim or the pinned inventory actually changed — not
  // on a date, and not on an unrelated catalog edit.
  const restsOnEvidence = decision.effective.provider !== decision.requested.provider;
  if (restsOnEvidence && decision.evidenceRevision !== EVIDENCE_REVISION) {
    return unavailable(decision, "evidence_expired");
  }
  // The catalog half. It sits after evidence because the two answer different
  // questions about the same decision — "is the equivalence claim still
  // proven?" then "does the catalog still describe this route the way the
  // decision recorded it?" — and before the runtime checks because a route the
  // catalog no longer offers should say so, rather than reporting whichever
  // runtime fact happens to be missing on this particular machine.
  const disagreement = catalogAgreementRefusal(decision);
  if (disagreement) return unavailable(decision, disagreement);
  if (decision.requirements.runtime === "isolated_sandbox" && facts.runtime === "host") {
    return unavailable(decision, "runtime_capability_missing");
  }
  // Studio's filesystem policy is server-derived. A turn that cannot carry it
  // fails closed here rather than running unconfined.
  //
  // Both sides are read. `resolveRoute` refuses outright when the facts do not
  // carry filesystem authority, so every decision this system produces records
  // `filesystemAuthority: true` — and one that does not was not produced by it.
  // A backfill, a restore, or a second writer is the same threat model
  // `decisionMatchesSelection` already guards for, and admitting a decision
  // that states on its face that it runs without Studio's filesystem authority
  // is the unconfined fallback the contract forbids.
  if (!decision.requirements.filesystemAuthority || !facts.filesystemAuthority) {
    return unavailable(decision, "filesystem_confinement_unavailable");
  }
  const available = new Set(facts.availableTools);
  if (!decision.requirements.tools.every((tool) => available.has(tool))) {
    return unavailable(decision, "mcp_tool_missing");
  }
  return { outcome: "admitted", decision };
}
