/**
 * What Studio can actually PROVE about a proposed alternative route.
 *
 * The bug this module exists to prevent: `providers/cursor/model-map.ts` treats
 * an authenticated `cursor-agent --list-models` inventory as proof that
 * `cursor/claude-fable-5-high` IS Studio's Fable 5 at High. It is not. An
 * inventory proves that Cursor advertises a token. It says nothing about which
 * underlying model revision answers, or what "high" means to Cursor's router.
 *
 * So evidence is typed by KIND, and the kinds are not interchangeable:
 *
 * - `authenticated_inventory` — the token exists and the account may call it.
 *   Establishes AVAILABILITY only. It can never, on its own, upgrade a route to
 *   `exact`; it can only INVALIDATE one that has gone stale.
 * - `first_party_semantics` — a Cursor document or written support statement
 *   naming the underlying model/revision and the exact reasoning semantics.
 *   This is the claim inventory cannot make, and Studio does not have it today.
 * - `adapter_argv` — proof that Studio's adapter sends the exact token unchanged
 *   and drops no effort.
 * - `capability_parity` — proof of tools/MCP, filesystem authority, context,
 *   billing, runtime, resume, and cleanup parity.
 *
 * An `exact` transparent route needs ALL FOUR. Output-quality comparisons are
 * deliberately not a kind: "it answered similarly" is not identity.
 */

import { createHash } from "node:crypto";
import type { RouteRefusalReason } from "./types.ts";

const EVIDENCE_KINDS = [
  "authenticated_inventory",
  "first_party_semantics",
  "adapter_argv",
  "capability_parity",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/**
 * The date half of the evidence revision. The digest half is derived below.
 */
const EVIDENCE_REVISION_DATE = "2026-11-25";

export interface EvidenceRecord {
  kind: EvidenceKind;
  /** A human-checkable citation: a CLI invocation, a document, a support thread. */
  source: string;
  /** ISO date the evidence was observed. */
  observedAt: string;
  /** Optional digest of the observed artifact (e.g. the normalized inventory token set). */
  digest?: string;
}

/** A proposed "this Cursor token may stand in for that native model" claim, plus what backs it. */
export interface AlternativeClaim {
  /** Catalog id of the Cursor row being proposed. */
  alternativeId: string;
  /** Catalog id of the native row it would stand in for. */
  nativeId: string;
  records: readonly EvidenceRecord[];
}

/**
 * The pinned authenticated inventory. This is the ONLY thing the current Cursor
 * mapping was ever built on, recorded here explicitly so its limits are legible
 * and so the drift checker has something to compare against.
 *
 * Recorded fields are deliberately minimal: CLI version, normalized token set,
 * timestamp, digest. No account identifiers, no credentials.
 */
export interface InventorySnapshot {
  cliVersion: string;
  observedAt: string;
  /** Normalized, sorted bare `--model` tokens as advertised by the account. */
  tokens: readonly string[];
  digest: string;
}

export const PINNED_CURSOR_INVENTORY: InventorySnapshot = {
  // The nightly inventory's sandbox-pinned CLI listed every token below on 2026-11-25.
  cliVersion: "cursor-agent 2026.07.20-8cc9c0b",
  observedAt: "2026-11-25",
  tokens: [
    "claude-fable-5-high",
    "claude-opus-4-8-high",
    "claude-opus-5-high",
    "claude-sonnet-5-high",
    "composer-2.5",
    "cursor-grok-4.6-high",
    "gemini-3.1-pro",
    "gemini-3.8-flash-high",
    "glm-5.2-high",
    "glm-5.2-max",
    "gpt-5.3-codex",
    "gpt-5.5-high",
    "gpt-5.6-luna-high",
    "gpt-5.6-sol-high",
    "gpt-5.6-terra-high",
    "grok-4.7-high",
    "kimi-k3-high",
  ],
  digest: "pinned-inventory-2026-11-25",
};

const INVENTORY_EVIDENCE: EvidenceRecord = {
  kind: "authenticated_inventory",
  source: "cursor-agent --list-models (pinned authenticated inventory)",
  observedAt: PINNED_CURSOR_INVENTORY.observedAt,
  digest: PINNED_CURSOR_INVENTORY.digest,
};

/**
 * Every transparent-route claim Studio currently makes, with the evidence that
 * actually exists for it.
 *
 * Note what is absent from every single row: `first_party_semantics`. That is
 * not an oversight to be filled in later by a confident guess — it is the whole
 * finding. Until Cursor states which model and which reasoning policy answers
 * these tokens, none of these claims can resolve to `exact`, and the pairs stay
 * native (see the Fable/Opus/Sonnet proof gate in the release issue).
 */
export const ALTERNATIVE_CLAIMS: readonly AlternativeClaim[] = [
  { alternativeId: "cursor/claude-opus-4-8-high", nativeId: "claude-opus-4-8[1m]", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/claude-opus-5-high", nativeId: "claude-opus-5", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/claude-fable-5-high", nativeId: "claude-fable-5", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/claude-sonnet-5-high", nativeId: "claude-sonnet-5", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/gpt-5.5-high", nativeId: "gpt-5.5", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/gpt-5.6-sol-high", nativeId: "gpt-5.6-sol", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/gpt-5.6-terra-high", nativeId: "gpt-5.6-terra", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/gpt-5.6-luna-high", nativeId: "gpt-5.6-luna", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/gpt-5.3-codex", nativeId: "gpt-5.3-codex", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/glm-5.2-high", nativeId: "z-ai/glm-5.2", records: [INVENTORY_EVIDENCE] },
  { alternativeId: "cursor/kimi-k3-high", nativeId: "moonshotai/kimi-k3", records: [INVENTORY_EVIDENCE] },
];

/**
 * How strong the evidence for an alternative is.
 *
 * - `exact_proven` — all four kinds present.
 * - `inventory_only` — the token is known to exist and nothing more.
 * - `missing` — no claim is recorded at all.
 */
export type EvidenceState = "exact_proven" | "inventory_only" | "missing";

const REQUIRED_FOR_EXACT: readonly EvidenceKind[] = EVIDENCE_KINDS;

const CLAIMS_BY_ALTERNATIVE: ReadonlyMap<string, AlternativeClaim> = new Map(
  ALTERNATIVE_CLAIMS.map((claim) => [claim.alternativeId, claim]),
);

/** The recorded claim for a Cursor row, or null when Studio proposes no equivalence for it. */
export function alternativeClaim(alternativeId: string): AlternativeClaim | null {
  return CLAIMS_BY_ALTERNATIVE.get(alternativeId) ?? null;
}

/** The claim proposed for a native model, if any. */
export function claimForNativeModel(nativeId: string): AlternativeClaim | null {
  return ALTERNATIVE_CLAIMS.find((claim) => claim.nativeId === nativeId) ?? null;
}

/**
 * Grade a claim. Inventory alone is deliberately NOT enough — that single rule
 * is what separates "Cursor sells a token with this name" from "this is the
 * same model at the same reasoning tier".
 */
export function evidenceStateFor(claim: AlternativeClaim | null): EvidenceState {
  if (!claim || claim.records.length === 0) return "missing";
  const kinds = new Set(claim.records.map((record) => record.kind));
  if (REQUIRED_FOR_EXACT.every((kind) => kinds.has(kind))) return "exact_proven";
  return "inventory_only";
}

/**
 * WHY a claim is not admissible, in the closed refusal vocabulary.
 *
 * `resolveRoute` used to collapse every evidence shortfall into
 * `no_exact_equivalent`. That is true but useless: "we never proved this pair"
 * and "we proved it against a model list the provider has since changed" need
 * different answers from a human, and the vocabulary already had words for
 * both — they were simply never produced, which made two thirds of the evidence
 * branch of `RouteRefusalReason` decorative.
 *
 * The grading is deliberately content-derived, with no clock. An age-based
 * expiry would make routing answer differently on a date nobody chose, which is
 * the same shape as a hardcoded fixture ageing out of its own retention window.
 * Staleness here means the claim cites an inventory observation that is no
 * longer the one the catalog is pinned to — a fact about the repository's own
 * content, checkable in a test that cannot rot.
 *
 * Returns `null` when the claim is admissible.
 */
export function evidenceRefusal(claim: AlternativeClaim | null): RouteRefusalReason | null {
  // Nothing proposed this pair at all.
  if (!claim) return "no_exact_equivalent";
  // A required kind was never recorded: the pair is unproven, not stale.
  if (missingEvidenceKinds(claim).length > 0) return "no_exact_equivalent";
  const inventory = claim.records.find((record) => record.kind === "authenticated_inventory");
  // `missingEvidenceKinds` proved the kind is present, so a digest-less record
  // is a malformed one: it cites an inventory nobody can identify.
  if (!inventory?.digest) return "inventory_unknown";
  // The claim was graded against a different inventory than the catalog now
  // pins. Availability has to be re-observed before the pair is admissible
  // again — and re-observing it never promotes the claim on its own.
  if (inventory.digest !== PINNED_CURSOR_INVENTORY.digest) return "inventory_stale";
  return null;
}

/** The evidence kinds a claim still needs before it could become `exact`. */
export function missingEvidenceKinds(claim: AlternativeClaim | null): readonly EvidenceKind[] {
  if (!claim) return REQUIRED_FOR_EXACT;
  const kinds = new Set(claim.records.map((record) => record.kind));
  return REQUIRED_FOR_EXACT.filter((kind) => !kinds.has(kind));
}

/**
 * sha256 of the claims and the pinned inventory they rest on.
 *
 * The catalog had a pinned digest a human had to keep in step with its
 * revision; evidence had no guard at all, so a claim could gain or lose a
 * record and every persisted decision would still carry an
 * `evidenceRevision` that looked current. Deriving the revision from the
 * records themselves is what makes replay honest: change what Studio claims to
 * know, and decisions resolved under the old claims stop matching.
 */
export const EVIDENCE_RECORDS_DIGEST = createHash("sha256")
  .update(JSON.stringify({ claims: ALTERNATIVE_CLAIMS, inventory: PINNED_CURSOR_INVENTORY }))
  .digest("hex");

/** Date stamp plus evidence content, so a claim edit cannot reuse a revision. */
export const EVIDENCE_REVISION = `${EVIDENCE_REVISION_DATE}+${EVIDENCE_RECORDS_DIGEST.slice(0, 12)}`;
