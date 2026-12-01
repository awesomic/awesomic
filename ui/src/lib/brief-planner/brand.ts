import type { BriefBrandFacts, BriefBrandState, BriefPlan } from "@/api/brief-planner";
import { MAX_PALETTE_COLORS, PALETTE_ENTRY_PATTERN, PICK_FOR_ME_LABEL } from "@/api/brief-planner";

/** Why a lookup found no brand. */
export type BriefBrandReason = BriefBrandState["reason"];

/**
 * The brand card's states (AWE-244).
 *
 * The plan carries where the brand is; this module turns that into what the
 * card shows, so the component stays thin and every state is testable without
 * a browser.
 *
 * The card is hidden when there is nothing to say: a plan that never looked a
 * site up shows no card at all.
 */
export type BrandCardState =
  /** Nothing to show: no brand was looked up and none is saved. */
  | { kind: "hidden" }
  /** The lookup is running. The card says so and asks for nothing. */
  | { kind: "looking" }
  /** There is no brand. The reason says what happened; the planner moved on. */
  | { kind: "not_found"; reason: BriefBrandReason }
  /** A brand the client has not confirmed yet. */
  | { kind: "found"; facts: BriefBrandFacts }
  /** The team's saved brand: it is already theirs. */
  | { kind: "saved"; facts: BriefBrandFacts };

/** What the card shows, for the brand a plan carries. */
export function brandCardState(brand: BriefBrandState | null): BrandCardState {
  if (!brand) return { kind: "hidden" };
  if (brand.status === "looking") return { kind: "looking" };
  if (brand.status === "not_found") return { kind: "not_found", reason: brand.reason ?? null };
  if ((brand.status === "found" || brand.status === "saved") && brand.facts) {
    return { kind: brand.status, facts: brand.facts };
  }
  // A status with no facts is a brand that cannot be shown: the card says
  // nothing rather than an empty name.
  return { kind: "hidden" };
}

/** A hex colour the card may show: #rgb or #rrggbb. */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
/** The most swatches the card has room for. */
const MAX_SWATCHES = 6;

/**
 * The colours the card shows as swatches.
 *
 * Only hex colours are shown, and never more than the card has room for. The
 * check is here as well as in the writers: a colour that reached the plan
 * from anywhere else never reaches the page.
 */
export function brandSwatches(facts: BriefBrandFacts): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const color of facts.colors) {
    const value = color.trim().toLowerCase();
    if (!HEX_COLOR.test(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= MAX_SWATCHES) break;
  }
  return out;
}

/** A hex colour inside a line of text: `#` and 3 or 6 hex digits, not followed by another word character. */
const HEX_IN_TEXT = /#(?:[0-9a-f]{6}|[0-9a-f]{3})(?![0-9a-z_])/gi;

/**
 * The hex colours a line of text names, as swatches (#4879): the "Pick for me"
 * palette the planner proposes in an option ("Pick for me: sage #9CAF88, …"),
 * and the answer that chose it in the brief. Lower-cased, deduplicated, at
 * most what the card has room for; a line with none shows no swatches.
 */
export function textSwatches(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(HEX_IN_TEXT)) {
    const value = match[0].toLowerCase();
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= MAX_SWATCHES) break;
  }
  return out;
}

/**
 * The palette of a "Pick for me" option label ("Pick for me: sage #9CAF88,
 * cream #F5F0E1"), as the worker reads it (`parsePickedPalette`): short
 * `name #RRGGBB` pairs only, everything else dropped. Empty when the label is
 * not a palette or nothing parses.
 */
export function pickedPalette(label: string): Array<{ name: string; hex: string }> {
  const prefix = `${PICK_FOR_ME_LABEL}:`;
  if (!label.startsWith(prefix)) return [];
  return label
    .slice(prefix.length)
    .split(",")
    .map((entry) => PALETTE_ENTRY_PATTERN.exec(entry.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .slice(0, MAX_PALETTE_COLORS)
    .map((match) => ({ name: (match[1] ?? "").trim(), hex: (match[2] ?? "").toLowerCase() }));
}

/**
 * Whether the page should read the plan again for its brand: while the lookup
 * runs and the card can still show it. Once the build starts the card is gone,
 * so a lookup a worker restart left `looking` never polls an open page forever.
 */
export function pollsForBrand(plan: Pick<BriefPlan, "status" | "brand"> | null): boolean {
  return plan?.brand?.status === "looking" && (plan.status === "planning" || plan.status === "ready");
}
