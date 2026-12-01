/**
 * Shared UI types for the consistency panel surface.
 *
 * These are the domain literal unions consumed by `ConsistencyPanel`,
 * `FileSemanticsControls`, `FolderHeuristicPreview`, `ProposedFactsReview`
 * and `ConsistencyBundleViewer`. Mirror the backend enums in
 * `worker-engine/src/shared/types/consistency.ts` (camelCase here, snake_case
 * over the wire — `api/client.ts request()` converts at the boundary).
 *
 * Keep the lists in lockstep with the SQL CHECK constraints in migrations
 * 067–070. A drift here vs the DB silently strips rows at the API boundary.
 */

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

export const FACT_CATEGORIES = ["brand", "product", "voice", "visual", "workflow", "negative_constraint"] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

export const FACT_STATUSES = ["proposed", "active", "rejected", "superseded"] as const;
export type FactStatus = (typeof FACT_STATUSES)[number];

/** Source of context that fed a run, ordered by precedence (§2.2). */
export type ConsistencySourceKind =
  | "user_brief"
  | "pinned_files"
  | "project_design_md"
  | "team_design_md"
  | "consistency_asset"
  | "memory_facts"
  | "skills_templates"
  | "role_prompt";

export interface ConsistencySource {
  kind: ConsistencySourceKind;
  /** Display label (e.g. "Project DESIGN.md", "Team brand v3"). */
  label: string;
  /** "active" / "missing" / "conflict" — drives the panel badge. */
  state: "active" | "missing" | "conflict" | "fallback";
  /** Optional human-readable note (resolution reason, conflict winner, etc.). */
  note?: string;
}

export interface ConsistencyFileSemantic {
  fileId: string;
  fileName: string;
  assetClass: AssetClass;
  authority: AssetAuthority;
  reusePolicy: ReusePolicy;
  classifiedBy: "heuristic" | "agent" | "user";
}

export interface ConsistencyConflict {
  /** Field/topic the conflict concerns (e.g. "palette", "voice"). */
  topic: string;
  winnerKind: ConsistencySourceKind;
  loserKind: ConsistencySourceKind;
  reason: string;
}

export interface ConsistencyUsedFile {
  fileId: string;
  fileName: string;
  /** From `project_file_usage.usage_type`. */
  usageType: "reused_asset" | "reference_only" | "content_source" | "brand_rule" | "edited";
  phase: string;
  role: string;
}

export interface DesignMdChainEntry {
  level: "project" | "team";
  hasContent: boolean;
  /** Last-edited or last-resolved-from. */
  updatedAt?: string;
}

export interface ProposedFact {
  id: string;
  category: FactCategory;
  fact: string;
  status: FactStatus;
  proposedBy: "user" | "agent";
  confidence: number | null;
  createdAt: string;
}

/**
 * Top-level data shape consumed by ConsistencyPanel. Parent components shape
 * this from existing run-progress / project-context queries; the panel itself
 * is a pure renderer.
 */
export interface ConsistencyPanelData {
  sources: ConsistencySource[];
  designMdChain: DesignMdChainEntry[];
  selectedFiles: ConsistencyFileSemantic[];
  conflicts: ConsistencyConflict[];
  proposedFacts: ProposedFact[];
  /** Populated only after a run completes. */
  usedFiles: ConsistencyUsedFile[];
}
