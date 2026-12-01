/**
 * Does the catalog still say what a stored decision says it said?
 *
 * A `RouteDecisionV1` is a snapshot of two different things. Half of it is
 * dynamic facts the caller probed — provider enablement, auth, runtime, tools —
 * and `revalidateRouteDecision` has always re-checked those. The other half is
 * copied out of the catalog row at resolution time: the token that will run,
 * the tier it runs at, its harness, its context window, its resume behaviour,
 * whether the selection was pinned, and whether the tier was Studio's or a
 * fixed policy. Nothing re-checked those, so a catalog edit moved the rules
 * under every already-stored decision and the decision fired anyway.
 *
 * Concretely: shrink `contextTokens` on a row, swap its `harness`, or change
 * the tier its token encodes, and a schedule created last month still fires —
 * replaying a decision that describes a route the catalog no longer offers.
 * That is a silent change of what runs, which is the one thing this contract
 * exists to prevent.
 *
 * ## This verifies; it does not resolve
 *
 * `revalidate.ts` says resolution must happen exactly once, and it is right.
 * The distinction that matters is not "touches the catalog" but "can produce a
 * different route". This module's entire output is one refusal reason or
 * `null`: there is no shape here that can name an alternative row, and no
 * caller can obtain one from it. It can only ever agree with the stored
 * decision or refuse it, so it cannot become a second resolution.
 *
 * ## Scope: this row, not the whole catalog
 *
 * The issue is explicit that an inventory change "invalidates affected
 * alternatives only". So this compares the stored decision against ITS OWN
 * rows and never against a global revision, and an unrelated row edit leaves
 * every other decision admissible.
 *
 * ## Every field, every time
 *
 * There is deliberately no short-circuit on a stored catalog revision. An
 * earlier draft skipped the comparisons when the decision claimed the current
 * revision, reasoning that a content digest proves the rows did not move. It
 * proves exactly that and nothing more: it never proves the stored JSONB was
 * produced FROM those rows. A structurally valid decision carrying the current
 * revision and, say, an empty `requirements.tools` would have been admitted
 * without a single field being compared — the gate weakened by the very value
 * that was supposed to justify skipping it. The comparisons are cheap; they run
 * every time, and the revision field is gone.
 */

import {
  acceptsRequestedEffort,
  type CapabilityRow,
  capabilityRow,
  capabilityRowForExecutionToken,
  effectiveEffortFor,
} from "./catalog.ts";
import { alternativeClaim, evidenceRefusal, evidenceStateFor } from "./evidence.ts";
import type { Equivalence, RouteDecisionV1, RouteRefusalReason } from "./types.ts";

/**
 * The rows a stored decision names, or the reason the catalog no longer offers
 * them.
 *
 * `requested` is the row the user selected; `effective` is the row that
 * actually executes. They are the same object for a native decision and differ
 * only for a proven transparent alternative.
 */
type RowPair = { requested: CapabilityRow; effective: CapabilityRow };

function rowsFor(decision: RouteDecisionV1): RowPair | RouteRefusalReason {
  const requested = capabilityRow(decision.requested.model);
  if (!requested || requested.provider !== decision.requested.provider) return "model_unavailable";
  // Looked up by the token the decision says will be SENT, not by a Studio id
  // reconstructed from it. A row whose token was renamed therefore reads as
  // gone — which it is, for the purpose of replaying this decision.
  const effective = capabilityRowForExecutionToken(decision.effective.provider, decision.effective.token);
  if (!effective) return "model_unavailable";
  // A decision that did not substitute must still execute the row it selected.
  const substituted = decision.effective.provider !== decision.requested.provider;
  if (!substituted && effective !== requested) return "model_unavailable";
  return { requested, effective };
}

/**
 * The reason the current catalog contradicts a stored decision, or `null` when
 * it still agrees.
 *
 * Each disagreement maps onto the closed refusal vocabulary rather than a new
 * one, so a route that becomes unroutable reports the same reason whether it
 * failed at resolution, at revalidation, or here.
 */
export function catalogAgreementRefusal(decision: RouteDecisionV1): RouteRefusalReason | null {
  const rows = rowsFor(decision);
  if (typeof rows === "string") return rows;
  const { requested, effective } = rows;
  const substituted = decision.effective.provider !== decision.requested.provider;

  // A transparent route rests on a CLAIM about a specific pair, and until now
  // nothing re-checked which pair. `rowsFor` proves the stored token is still a
  // row; every comparison after it is a property of that row alone. So a stored
  // decision naming a Claude model could carry any other current Cursor token
  // that happens to share the tier, harness, tools, context window and payer —
  // every check passed, and a different model ran.
  //
  // `resolveRoute` never admitted that pair: it requires the claim to name THIS
  // requested row and to be `exact_proven`. Both are re-asked here, because both
  // are catalog facts the decision copied and neither is implied by the row.
  // `revalidateRouteDecision`'s `evidenceRevision` check is a different
  // question — it catches an evidence EDIT under a pair that was proven, not a
  // pair that was never proven at all.
  if (substituted) {
    const claim = alternativeClaim(effective.id);
    if (!claim || claim.nativeId !== requested.id) return "no_exact_equivalent";
    const evidenceGap = evidenceRefusal(claim);
    if (evidenceGap) return evidenceGap;
    if (evidenceStateFor(claim) !== "exact_proven") return "no_exact_equivalent";
  }

  // The runtime the CATALOG now demands, not the one the decision was admitted
  // for. `revalidateRouteDecision` compares `requirements.runtime` against the
  // acquired runtime, which is the right question about the decision — but it
  // cannot see a row that has since become `requiresIsolatedRuntime`. Without
  // this, a host decision stored before that edit replays forever, running
  // unisolated a route the catalog now says cannot be. It is the same failure
  // this module exists for: a catalog edit moving the rules under a stored
  // decision that fires anyway.
  if (effective.requiresIsolatedRuntime && decision.requirements.runtime !== "isolated_sandbox") {
    return "runtime_capability_missing";
  }

  // The effort half. The requested tier must still be one this row can honour,
  // and the tier the decision recorded as EFFECTIVE must still be the tier that
  // pair physically runs. A row that gained a fixed policy, changed the tier its
  // token encodes, or changed what an omitted effort resolves to fails here
  // instead of running a different tier than the decision promised.
  if (!acceptsRequestedEffort(requested, decision.requested.effort)) return "unsupported_effort";
  const effectiveEffort = substituted
    ? effectiveEffortFor(effective, null)
    : effectiveEffortFor(requested, decision.requested.effort);
  if (effectiveEffort !== decision.effective.effort) return "unsupported_effort";

  // How faithfully the decision claimed to reproduce the selection. Both are
  // recomputed the way `resolveRoute` derived them, so a row that gained or
  // lost a fixed policy, or became a router rather than a pinned model, no
  // longer matches the claim the stored decision makes about it.
  const equivalence: Equivalence = substituted ? "exact" : requested.effort.fixed !== null ? "fixed_policy" : "exact";
  if (decision.equivalence !== equivalence) return "no_exact_equivalent";
  if (decision.selectionKind !== effective.selectionKind) return "no_exact_equivalent";

  // Same model behind a different harness is not the same product (types.ts),
  // and a follow-up turn that can no longer continue the same provider thread
  // is not the route the decision was admitted as.
  if (decision.requirements.harness !== effective.harness) return "no_exact_equivalent";
  if (decision.requirements.resume !== effective.resume) return "no_exact_equivalent";

  // A context window Studio no longer claims — or claims at a different size —
  // is `context_unknown` for this decision: the window it was admitted with is
  // not the one the catalog now states.
  if (effective.contextTokens === null || effective.contextTokens !== decision.requirements.contextTokens) {
    return "context_unknown";
  }

  // The tool set is compared against the CATALOG here, not only against the
  // runtime's offer in `revalidateRouteDecision`. That check asks "does the
  // runtime deliver everything this decision needs", which an emptied stored
  // list satisfies vacuously — a decision that demands nothing passes a gate
  // that offers nothing. Comparing it to the row instead means the demand
  // itself cannot be quietly weakened.
  if (!sameTools(decision.requirements.tools, effective.tools)) return "mcp_tool_missing";

  // The payer is row-derived too, and `start-scheduled-turn.ts` bills a replay
  // with the stored value rather than re-deriving it. A row whose declared
  // payer moved must not be charged against the old one.
  if (decision.requirements.billingIdentity !== effective.billingIdentity) return "billing_unknown";
  return null;
}

/**
 * Set equality: order is a serialization detail, membership is the contract.
 *
 * Both sides are reduced to sets BEFORE the sizes are compared, because
 * comparing a list length against a set is not set equality and left a hole
 * a stored decision could be edited through: `[project_files, project_files]`
 * has the same length as `[project_files, browser]` and every one of its
 * entries is declared, so it passed here — and it demands only
 * `project_files`, so the runtime check in `revalidateRouteDecision` passed
 * too. A duplicate was a way to drop a required tool while staying
 * structurally valid, which is the opposite of what this comparison exists
 * to guarantee.
 */
function sameTools(stored: readonly string[], row: readonly string[]): boolean {
  const declared = new Set(row);
  const demanded = new Set(stored);
  if (demanded.size !== declared.size) return false;
  for (const tool of demanded) {
    if (!declared.has(tool)) return false;
  }
  return true;
}
