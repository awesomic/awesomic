/**
 * Pure label/badge mappings for consistency UI. Kept separate from
 * components so they're greppable when an enum drifts and unit-testable.
 */

import type { AssetAuthority, AssetClass, ConsistencySourceKind, FactCategory, FactStatus, ReusePolicy } from "./types";

const SOURCE_LABELS: Record<ConsistencySourceKind, string> = {
  user_brief: "User brief",
  pinned_files: "Pinned files",
  project_design_md: "Project DESIGN.md",
  team_design_md: "Team DESIGN.md",
  consistency_asset: "Consistency asset",
  memory_facts: "Memory facts",
  skills_templates: "Skills / templates",
  role_prompt: "Role prompt",
};

const ASSET_CLASS_LABELS: Record<AssetClass, string> = {
  logo: "Logo",
  font: "Font",
  color_palette: "Palette",
  mascot: "Mascot",
  background_image: "Background",
  banner: "Banner",
  graphic: "Graphic",
  presentation_pdf: "Presentation",
  figma: "Figma",
  website: "Website",
  screenshot: "Screenshot",
  copy_doc: "Copy doc",
  generated_artifact: "Generated",
  other: "Other",
};

const AUTHORITY_LABELS: Record<AssetAuthority, string> = {
  canonical: "Canonical",
  strict_reuse: "Strict reuse",
  reference_only: "Reference only",
  inspiration: "Inspiration",
  deprecated: "Deprecated",
  forbidden: "Forbidden",
};

const REUSE_POLICY_LABELS: Record<ReusePolicy, string> = {
  reusable: "Reusable",
  strict_reuse: "Strict reuse",
  reference_only: "Reference only",
  ask_first: "Ask first",
  forbidden: "Forbidden",
};

const FACT_CATEGORY_LABELS: Record<FactCategory, string> = {
  brand: "Brand",
  product: "Product",
  voice: "Voice",
  visual: "Visual",
  workflow: "Workflow",
  negative_constraint: "Negative",
};

const FACT_STATUS_BADGES: Record<FactStatus, "neutral" | "success" | "warning" | "destructive" | "info"> = {
  proposed: "info",
  active: "success",
  rejected: "neutral",
  superseded: "neutral",
};

export function sourceLabel(kind: ConsistencySourceKind): string {
  return SOURCE_LABELS[kind];
}

export function assetClassLabel(value: AssetClass): string {
  return ASSET_CLASS_LABELS[value];
}

export function authorityLabel(value: AssetAuthority): string {
  return AUTHORITY_LABELS[value];
}

export function reusePolicyLabel(value: ReusePolicy): string {
  return REUSE_POLICY_LABELS[value];
}

export function factCategoryLabel(value: FactCategory): string {
  return FACT_CATEGORY_LABELS[value];
}

export function factStatusBadgeVariant(value: FactStatus): "neutral" | "success" | "warning" | "destructive" | "info" {
  return FACT_STATUS_BADGES[value];
}
