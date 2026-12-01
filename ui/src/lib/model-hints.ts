import type { VariantProps } from "class-variance-authority";

import type { badgeVariants } from "@/components/ui/badge";

type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;

/**
 * Plain-language model guidance shown on the agent-settings model lists.
 *
 * `archetype` and `cost` are named tokens that cross the registry -> tag-render
 * boundary (AGENTS.md § Non-negotiable implementation rules): the registries produce them and
 * `ModelHintTags` consumes them through the metadata maps below. Everything
 * here is static editorial copy — relative within our own roster, not a live
 * feed — so it is versioned in the registries and pinned by model-hints.test.ts.
 */
export type ModelArchetype = "top-tier" | "balanced" | "fast-cheap" | "value";
export type ModelCostTier = "low" | "mid" | "high";

export interface ModelHint {
  archetype: ModelArchetype;
  cost: ModelCostTier;
  /** One-line "best for" summary, kept to ~6 words so it fits a single row. */
  bestFor: string;
  /** Optional finer breakdown surfaced only in the hover tooltip. */
  intelligence?: string;
  speed?: string;
}

export const ARCHETYPE_META: Record<ModelArchetype, { label: string; variant: BadgeVariant; blurb: string }> = {
  "top-tier": {
    label: "Top-tier",
    variant: "warning",
    blurb: "Most capable — premium price, a little slower.",
  },
  balanced: {
    label: "Balanced",
    variant: "info",
    blurb: "The everyday sweet spot of quality, speed and price.",
  },
  "fast-cheap": {
    label: "Fast & cheap",
    variant: "success",
    blurb: "Quick and inexpensive for drafts and high volume.",
  },
  value: {
    label: "Value",
    variant: "neutral",
    blurb: "Smart for the price — strong cost-to-quality.",
  },
};

export const COST_META: Record<ModelCostTier, { signs: string; label: string }> = {
  low: { signs: "$", label: "Lower cost" },
  mid: { signs: "$$", label: "Mid cost" },
  high: { signs: "$$$", label: "Premium cost" },
};

/** The full cost meter (dimmed remainder is derived by slicing off the active signs). */
export const ALL_COST_SIGNS = COST_META.high.signs;

export function getArchetypeMeta(archetype: ModelArchetype): { label: string; variant: BadgeVariant; blurb: string } {
  return ARCHETYPE_META[archetype];
}

export function getCostMeta(cost: ModelCostTier): { signs: string; label: string } {
  return COST_META[cost];
}
