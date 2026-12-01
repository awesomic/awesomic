/**
 * Feature 09 — Consistency Layer types.
 *
 * Mirrors the SQL CHECK enums in migrations 068–071. Update both sides
 * together: a divergence here vs the DB silently strips rows at the API
 * boundary because Valibot/zod schemas downstream lift these unions.
 */

// ---------------------------------------------------------------------------
// Project file semantics (migration 068)
// ---------------------------------------------------------------------------

export const ASSET_CLASSES = [
  "logo",
  "font",
  "color_palette",
  "mascot",
  "background_image",
  "banner",
  "graphic",
  "presentation_pdf",
  "figma",
  "website",
  "screenshot",
  "copy_doc",
  "generated_artifact",
  "other",
] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

export const ASSET_AUTHORITIES = [
  "canonical",
  "strict_reuse",
  "reference_only",
  "inspiration",
  "deprecated",
  "forbidden",
] as const;
export type AssetAuthority = (typeof ASSET_AUTHORITIES)[number];

export const REUSE_POLICIES = ["reusable", "strict_reuse", "reference_only", "ask_first", "forbidden"] as const;
export type ReusePolicy = (typeof REUSE_POLICIES)[number];

export const CLASSIFIED_BY = ["heuristic", "agent", "user"] as const;
export type ClassifiedBy = (typeof CLASSIFIED_BY)[number];

export interface ProjectFileSemantics {
  file_id: string;
  asset_class: AssetClass;
  authority: AssetAuthority;
  reuse_policy: ReusePolicy;
  classified_by: ClassifiedBy;
  classified_at: Date;
  metadata: Record<string, unknown>;
  updated_at: Date;
}

// ---------------------------------------------------------------------------
// Project file usage (migration 069)
// ---------------------------------------------------------------------------

export const USAGE_TYPES = ["reused_asset", "reference_only", "content_source", "brand_rule", "edited"] as const;
export type UsageType = (typeof USAGE_TYPES)[number];

export interface ProjectFileUsage {
  id: string;
  run_id: string;
  file_id: string;
  file_version_id: string | null;
  phase: string;
  role: string;
  usage_type: UsageType;
  recorded_at: Date;
}

// ---------------------------------------------------------------------------
// Consistency assets (migration 070)
// ---------------------------------------------------------------------------

export const ASSET_STATUSES = ["draft", "ready", "published", "archived", "failed"] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

export const CONSISTENCY_ASSET_PURPOSES = ["prompt_context", "reference", "generated_from"] as const;
export type ConsistencyAssetPurpose = (typeof CONSISTENCY_ASSET_PURPOSES)[number];

export interface ConsistencyAsset {
  id: string;
  team_id: string;
  name: string;
  slug: string;
  status: AssetStatus;
  is_default: boolean;
  current_version_id: string | null;
  source_run_id: string | null;
  created_by: string | null;
  metadata: Record<string, unknown>;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConsistencyAssetVersion {
  id: string;
  asset_id: string;
  version_number: number;
  design_md_file_id: string | null;
  manifest_file_id: string | null;
  bundle_folder_id: string | null;
  manifest: Record<string, unknown>;
  checksum_sha256: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface RunConsistencyAsset {
  run_id: string;
  asset_id: string;
  asset_version_id: string;
  purpose: ConsistencyAssetPurpose;
  selected_by: string | null;
  created_at: Date;
}

// ---------------------------------------------------------------------------
// Consistency profile facts (migration 071)
// ---------------------------------------------------------------------------

export const FACT_SCOPES = ["project", "team"] as const;
export type FactScope = (typeof FACT_SCOPES)[number];

export const FACT_CATEGORIES = ["brand", "product", "voice", "visual", "workflow", "negative_constraint"] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

export const FACT_STATUSES = ["proposed", "active", "rejected", "superseded"] as const;
export type FactStatus = (typeof FACT_STATUSES)[number];

export const FACT_PROPOSED_BY = ["user", "agent"] as const;
export type FactProposedBy = (typeof FACT_PROPOSED_BY)[number];

export interface ConsistencyProfileFactSourceRef {
  type: string;
  id: string;
}

export interface ConsistencyProfileFact {
  id: string;
  project_id: string;
  scope: FactScope;
  category: FactCategory;
  fact: string;
  source_refs: ConsistencyProfileFactSourceRef[];
  confidence: number | null;
  status: FactStatus;
  proposed_by: FactProposedBy;
  reviewed_by: string | null;
  created_at: Date;
  updated_at: Date;
}
