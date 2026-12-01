/**
 * Compares a recorded Cursor inventory against the catalog and reports drift.
 *
 * Deliberately NON-GENERATING. It never edits the catalog, never records
 * evidence, and — most importantly — never promotes a newly-appeared token into
 * an equivalence claim. Drift can only ever INVALIDATE: a token that vanished
 * invalidates the claim built on it, because the one thing an inventory ever
 * proved was availability.
 *
 * The asymmetry is the point. Automatically adopting a new `claude-*-high`
 * token the moment Cursor ships it is precisely how inventory evidence turned
 * into an implied semantic guarantee in the first place.
 */

import { CAPABILITY_ROWS } from "./catalog.ts";
import seenFamiliesJson from "./cursor-seen-model-families.json";
import { ALTERNATIVE_CLAIMS, type InventorySnapshot } from "./evidence.ts";

export interface InventoryRename {
  from: string;
  to: string;
}

export interface InventoryDriftReport {
  /** Advertised by Cursor, absent from the catalog. Reported only — never adopted. */
  added: readonly string[];
  /** In the catalog, no longer advertised. */
  removed: readonly string[];
  /** Catalog Cursor rows whose token the snapshot cannot confirm either way. */
  unknown: readonly string[];
  /** A removal and an addition that share a model base — likely a tier rename. */
  renamed: readonly InventoryRename[];
  /** Claims whose Cursor token is gone or unconfirmed. These stop being admissible. */
  invalidatedClaims: readonly string[];
  clean: boolean;
}

/** `claude-fable-5-high` and `claude-fable-5-max` share the base `claude-fable-5`. */
function tokenBase(token: string): string {
  return token.replace(/-(?:high|max|fast)$/, "");
}

const CURSOR_ROWS = CAPABILITY_ROWS.filter((row) => row.provider === "cursor");

/**
 * Every Cursor token the catalog knows, retired replay rows included, so a
 * retired token Cursor still advertises is not reported as new.
 */
const KNOWN_CURSOR_TOKENS: ReadonlySet<string> = new Set(CURSOR_ROWS.map((row) => row.token));

/**
 * The tokens Studio still OFFERS. A retired replay row (`selectable: false`) is
 * retired precisely because Cursor stopped advertising it, so its absence is
 * the expected state, not drift.
 */
const OFFERED_CURSOR_TOKENS: readonly string[] = CURSOR_ROWS.filter((row) => row.selectable).map((row) => row.token);

export function compareInventory(snapshot: InventorySnapshot): InventoryDriftReport {
  const advertised = new Set(snapshot.tokens);

  const added = snapshot.tokens.filter((token) => !KNOWN_CURSOR_TOKENS.has(token)).sort();
  const removed = OFFERED_CURSOR_TOKENS.filter((token) => !advertised.has(token)).sort();

  const renamed: InventoryRename[] = [];
  for (const gone of removed) {
    const match = added.find((candidate) => tokenBase(candidate) === tokenBase(gone));
    if (match) renamed.push({ from: gone, to: match });
  }

  // A snapshot that lists nothing proves nothing: every offered Cursor row is unknown
  // rather than confirmed present. Fail closed, not open.
  const unknown = snapshot.tokens.length === 0 ? [...OFFERED_CURSOR_TOKENS].sort() : [];

  // Claims are judged over every Cursor row, retired ones included: a claim
  // rests on its token being advertised, whatever the picker offers. An empty
  // snapshot advertises nothing, so it invalidates every claim.
  const invalidatedClaims = ALTERNATIVE_CLAIMS.filter((claim) => {
    const row = CAPABILITY_ROWS.find((candidate) => candidate.id === claim.alternativeId);
    return row ? !advertised.has(row.token) : true;
  })
    .map((claim) => claim.alternativeId)
    .sort();

  return {
    added,
    removed,
    unknown,
    renamed,
    invalidatedClaims,
    clean: added.length === 0 && removed.length === 0 && unknown.length === 0,
  };
}

/**
 * The bare `--model` tokens in `cursor-agent --list-models` output, one
 * `<token> - <display name>` line each (pinned CLI 2026.07.20 and 2026.10.19).
 * The CLI may colour them and pads some names with zero-width spaces; anything
 * that is not such a line is ignored.
 */
export function parseCursorModelListing(text: string): string[] {
  const tokens = new Set<string>();
  const plain = Bun.stripANSI(text).replace(/[\u200b-\u200d\ufeff]/g, "");
  for (const line of plain.split(/\r?\n/)) {
    const token = /^([a-z0-9][a-z0-9.-]*) - \S/.exec(line.trim())?.[1];
    if (token) tokens.add(token);
  }
  return [...tokens].sort();
}

/**
 * The live listing advertises far more tokens than Studio adopts, so a live
 * check fails only when an offered model is gone or nothing could be confirmed.
 */
export function liveListingNeedsAction(report: InventoryDriftReport): boolean {
  return report.removed.length > 0 || report.unknown.length > 0;
}

/** A short human-readable drift summary for CI logs. Never prints credentials or account data. */
export function formatDriftReport(report: InventoryDriftReport): string {
  if (report.clean) return "Cursor inventory matches the catalog.";
  const lines: string[] = [];
  if (report.added.length > 0) lines.push(`added (not adopted): ${report.added.join(", ")}`);
  if (report.removed.length > 0) lines.push(`removed: ${report.removed.join(", ")}`);
  if (report.unknown.length > 0) lines.push(`unconfirmed: ${report.unknown.join(", ")}`);
  for (const rename of report.renamed) lines.push(`possible rename: ${rename.from} -> ${rename.to}`);
  if (report.invalidatedClaims.length > 0) lines.push(`invalidated claims: ${report.invalidatedClaims.join(", ")}`);
  return lines.join("\n");
}

/**
 * Cursor spells one model's tokens `<family>[-thinking][-<tier>][-fast]`; its older
 * tokens put `-thinking` after the tier (`claude-4.6-opus-high-thinking`).
 * Matching those positions, not stripping suffix words in a loop, keeps a model
 * whose own name ends in one of them: `grok-4.7-fast-high` is the family
 * `grok-4.7-fast`, not `grok-4.7`. A bare `grok-4.7-fast` with no tier still
 * reads as `grok-4.7`'s fast serving, which is what every such token Cursor
 * lists today is; a lab model with that exact name would not be proposed.
 */
const CURSOR_TOKEN_VARIANT =
  /(?:-thinking)?(?:-(?:none|minimal|low|medium|high|xhigh|extra-high|max))?(?:-thinking)?(?:-fast)?$/;

/**
 * The model a Cursor token runs: `claude-opus-4-8-thinking-xhigh-fast` is the
 * family `claude-opus-4-8`. Cursor lists ~280 tokens for ~45 models, so the
 * new-model watch compares families, not tokens.
 */
export function cursorModelFamily(token: string): string {
  return token.replace(CURSOR_TOKEN_VARIANT, "") || token;
}

function parseSeenFamilies(raw: unknown): ReadonlySet<string> {
  const families = (raw as { families?: unknown } | null)?.families;
  if (!Array.isArray(families) || families.some((family) => typeof family !== "string" || family === "")) {
    throw new Error('cursor-seen-model-families.json: "families" must be an array of non-empty strings');
  }
  return new Set(families as string[]);
}

/**
 * Every Cursor model family a person has already decided on, adopted or not.
 * The nightly watch proposes only families outside it; adopting or skipping a
 * family adds it here, in the same change.
 */
export const SEEN_CURSOR_MODEL_FAMILIES: ReadonlySet<string> = parseSeenFamilies(seenFamiliesJson);

/**
 * The families in a live listing nobody has decided on yet, each with the tokens
 * Cursor lists for it. Reported only: adopting one stays a human decision.
 */
export function newCursorModelFamilies(
  tokens: readonly string[],
  seen: ReadonlySet<string> = SEEN_CURSOR_MODEL_FAMILIES,
): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const token of [...tokens].sort()) {
    const family = cursorModelFamily(token);
    if (seen.has(family)) continue;
    found[family] = [...(found[family] ?? []), token];
  }
  return found;
}
