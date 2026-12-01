/**
 * User-facing copy for a route refusal.
 *
 * A refusal is the honest half of #1797: Studio checked the requested
 * provider/model/effort against the capability contract and stopped before
 * provider execution. Nothing ran, nothing was charged, no route was
 * substituted. The designer therefore needs the opposite of a crash message —
 * they need to know their selection was not run, and why, so they can pick
 * something that will run.
 *
 * The map is keyed on the closed `RouteRefusalReason` union, so a reason added
 * to the vocabulary cannot ship without copy: the `Record` makes the omission a
 * type error, and a focused test pins the key set as well.
 *
 * Copy rules, enforced by that test: no enum identifier reaches the user, and
 * every message says a provider was not reached. `routeRefusalMessage` prefixes
 * each one with `ROUTE_REFUSED_MESSAGE_PREFIX`, which is the single opening the
 * public-boundary sanitizer admits verbatim — the same bounded-producer bypass
 * `WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX` uses.
 */

import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { ROUTE_REFUSED_MESSAGE_PREFIX } from "@/shared/types/events.ts";
import type { RouteRefusalReason } from "./types.ts";

/** The sentence that follows the shared prefix, one per closed refusal reason. */
export const ROUTE_REFUSAL_COPY: Record<RouteRefusalReason, string> = {
  no_exact_equivalent:
    "there is no verified equal of the model you picked on that provider, and running a near-match would change your result.",
  unsupported_effort: "the model you picked cannot run at the reasoning level you asked for.",
  inventory_stale:
    "the provider's published model list has moved since we last verified this route, so we can no longer promise it runs what you picked.",
  inventory_unknown: "we could not read the provider's current model list, so this route is unverified.",
  evidence_expired: "the proof that this route runs exactly what you picked has aged out and needs re-checking.",
  provider_unavailable: "that provider is switched off right now.",
  model_unavailable: "that model is not available right now.",
  auth_unavailable: "we could not sign in to that provider.",
  runtime_capability_missing: "the workspace this run needs was not available.",
  mcp_tool_missing: "a tool this run needs was not available in the workspace.",
  filesystem_confinement_unavailable:
    "we could not guarantee the run would stay inside your project's files, and we will not run it unconfined.",
  context_unknown: "we do not know this model's context limit, so we cannot promise your input fits.",
  billing_unknown: "we could not establish which account this run would be charged to.",
  route_receipt_mismatch:
    "the saved record of this run does not describe the run we were about to start, so we stopped rather than run something you did not pick.",
};

/**
 * `auth_unavailable` on a self-hosted Studio. The person reading it runs the
 * instance and the missing key is theirs to add, so the key names are the
 * instruction (the same two keys `docs/self-hosting.md` asks for). Awesomic
 * Production keeps `ROUTE_REFUSAL_COPY`: its keys are Studio's own, and nobody
 * reading the message can set them.
 */
const SELF_HOSTED_AUTH_UNAVAILABLE_COPY =
  "this Studio has no key for that provider. Add OPENAI_API_KEY (Codex) or ANTHROPIC_API_KEY (Claude Code) to worker-engine/.env and restart the worker, or pick a model whose key is set.";

/** Not Awesomic Production: `instanceDefaults.awesomicUrl` is `null` only there. */
const SELF_HOSTED_EDITION = instanceDefaults.awesomicUrl !== null;

/** The sentence after the shared prefix, for this edition. */
export function routeRefusalCopy(reason: RouteRefusalReason): string {
  return SELF_HOSTED_EDITION && reason === "auth_unavailable"
    ? SELF_HOSTED_AUTH_UNAVAILABLE_COPY
    : ROUTE_REFUSAL_COPY[reason];
}

/**
 * The full sentence shown to the designer.
 *
 * Prefixed so the sanitizer lets it through: prose alone matches none of the
 * sanitizer's branches and would otherwise flatten to the generic
 * provider-failure default, which is the exact misreport this replaces.
 */
export function routeRefusalMessage(reason: RouteRefusalReason): string {
  return `${ROUTE_REFUSED_MESSAGE_PREFIX} — ${routeRefusalCopy(reason)}`;
}
