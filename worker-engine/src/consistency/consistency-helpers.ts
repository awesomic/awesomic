/**
 * Feature 09 §2.1, §2.2, §3.2 — consistency-context resolver.
 *
 * Wraps `resolveDesignMdChain` (project + team) and adds:
 *   - asset semantics (project_file_semantics joined with project_files)
 *   - selected consistency_asset_version (explicit > team default)
 *   - active consistency_profile_facts (manual review only — Req 5.3)
 *   - precedence trace + conflict log (currently warnings only — §2.2)
 *
 * Pure DB reads. Caller composes the snapshot into ProjectContext and
 * `buildSystemPrompt` injects a compact policy + fenced manifest. NEVER
 * threaded through `_upstream` (§4 #11, Req 7.1).
 *
 * Folder-level DESIGN.md is plumbed but ignored in v1 (§1.7).
 */

import type { PgPool } from "@/db/pool.ts";
import { type DesignMdResolution, resolveDesignMdChain } from "@/project-context/design-md-helpers.ts";
import type {
  AssetAuthority,
  AssetClass,
  ClassifiedBy,
  FactCategory,
  ReusePolicy,
} from "@/shared/types/consistency.ts";
import type { StorageDriver } from "@/storage/index.ts";

/** Single project-file row enriched with semantics. */
export interface ProjectFileSemanticEntry {
  file_id: string;
  name: string;
  kind: string;
  mime_type: string | null;
  size_bytes: number | null;
  asset_class: AssetClass | null;
  authority: AssetAuthority | null;
  reuse_policy: ReusePolicy | null;
  classified_by: ClassifiedBy | null;
}

/** Active fact (status='active') — only `active` enters the prompt context. */
export interface ActiveConsistencyFact {
  id: string;
  scope: "project" | "team";
  category: FactCategory;
  fact: string;
}

/** Snapshot of the consistency-asset version pinned for this run. */
export interface ConsistencyAssetSelection {
  asset_id: string;
  asset_version_id: string;
  version_number: number;
  name: string;
  slug: string;
  is_default: boolean;
  manifest_summary: Record<string, unknown> | null;
}

/** Source kind for the precedence trace. */
export type ConsistencySourceKind =
  | "user_brief"
  | "selected_files"
  | "design_md_project"
  | "design_md_team"
  | "consistency_asset"
  | "active_fact"
  | "role_prompt";

export interface ConsistencyPrecedenceEntry {
  kind: ConsistencySourceKind;
  rank: number;
  /** Stable identifier for diagnostics — file/asset id, level name, etc. */
  ref: string | null;
}

/** Recoverable warning: a source could not be loaded (Req 1.3). */
export interface ConsistencyWarning {
  kind: ConsistencySourceKind;
  ref: string | null;
  reason: string;
}

export interface ConsistencySnapshot {
  designMd: DesignMdResolution;
  /** Files with semantics (only files that have a row in project_file_semantics). */
  semanticFiles: ProjectFileSemanticEntry[];
  /** Pinned/selected files passed in `selectedProjectFileIds`, joined with semantics. */
  selectedFiles: ProjectFileSemanticEntry[];
  selectedAsset: ConsistencyAssetSelection | null;
  activeFacts: ActiveConsistencyFact[];
  precedence: ConsistencyPrecedenceEntry[];
  warnings: ConsistencyWarning[];
}

export interface ResolveConsistencyArgs {
  pool: PgPool;
  storage: StorageDriver;
  teamId: string;
  projectId: string;
  /** Optional explicit selection from agent-start payload. */
  consistencyAssetId?: string | null;
  consistencyAssetVersionId?: string | null;
  selectedProjectFileIds?: string[];
  /**
   * Folder-scope DESIGN.md override (v1.1). When the run start payload sets
   * `_folder_id`, the resolver pulls a folder-level DESIGN.md ahead of the
   * project + team chain (most-specific wins). Invalid UUIDs are dropped
   * silently; the resolver falls back to project + team scope.
   */
  folderId?: string | null;
}

/**
 * Hard cap on rows pulled into the prompt context — Req 5.4 (memory bounded
 * to small token budget) and §1.8 (consistency profile target 1–2 KB).
 */
const MAX_SEMANTIC_FILES = 200;
const MAX_ACTIVE_FACTS = 32;
const MAX_SELECTED_FILES = 32;

/**
 * Build a {@link ConsistencySnapshot} for one run-start. All reads are
 * scoped through `team_id` joins so a forged `consistencyAssetId` from
 * another team returns a warning, not data.
 */
export async function resolveConsistencyContext(args: ResolveConsistencyArgs): Promise<ConsistencySnapshot> {
  const { pool, storage, teamId, projectId } = args;
  const warnings: ConsistencyWarning[] = [];

  const folderId = args.folderId && /^[a-f0-9-]{36}$/.test(args.folderId) ? args.folderId : null;

  let designMd: DesignMdResolution;
  try {
    designMd = await resolveDesignMdChain({ pool, storage, teamId, projectId, folderId });
  } catch (err) {
    warnings.push({
      kind: "design_md_project",
      ref: projectId,
      reason: err instanceof Error ? err.message : "design_md_unavailable",
    });
    designMd = { effective: "", chain: [] };
  }

  const semanticFiles = await loadSemanticFiles(pool, teamId, projectId, MAX_SEMANTIC_FILES);

  const selectedIds = (args.selectedProjectFileIds ?? []).filter((id) => /^[a-f0-9-]{36}$/.test(id));
  const selectedFiles = selectedIds.length
    ? await loadSelectedFiles(pool, teamId, projectId, selectedIds.slice(0, MAX_SELECTED_FILES))
    : [];

  const selectedAsset = await loadSelectedAsset(pool, teamId, {
    consistencyAssetId: args.consistencyAssetId ?? null,
    consistencyAssetVersionId: args.consistencyAssetVersionId ?? null,
    warnings,
  });

  const activeFacts = await loadActiveFacts(pool, projectId, MAX_ACTIVE_FACTS);

  const precedence = buildPrecedenceTrace({
    designMd,
    selectedFiles,
    selectedAsset,
    activeFacts,
  });

  return { designMd, semanticFiles, selectedFiles, selectedAsset, activeFacts, precedence, warnings };
}

/**
 * Adapter from the resolver's structured `ConsistencySnapshot` to the
 * compact shape `consistency-prompt-blocks.ts` consumes
 * (`extractConsistencySnapshotFromInput`). The two shapes drifted during
 * parallel implementation; this is the single conversion point so the
 * runtime path matches the prompt-block schema without touching either
 * side's tests.
 *
 * - Files with `authority`/`reuse_policy` set become prompt-side `assets`.
 *   `url` is `null` here — sign-links are added by a downstream pass when
 *   a strict-reuse asset reaches `view_project_asset`.
 * - Only `active` facts are forwarded (resolver filtered already).
 * - `precedence_trace` collapses the entry list into one human-readable
 *   line so the LLM can quote it back if the reviewer challenges a source.
 */
export function toPromptSnapshot(snap: ConsistencySnapshot): {
  assets: Array<{
    id: string;
    display_name: string;
    url: string | null;
    asset_class: AssetClass;
    authority: AssetAuthority;
    reuse_policy: ReusePolicy;
    staged_path: string | null;
  }>;
  facts: Array<{ id: string; category: string; fact: string }>;
  precedence_trace: string | null;
  selected_consistency_asset: { name: string; version_number: number } | null;
} {
  const assets = snap.semanticFiles
    .filter(
      (
        f,
      ): f is ProjectFileSemanticEntry & {
        asset_class: AssetClass;
        authority: AssetAuthority;
        reuse_policy: ReusePolicy;
      } => f.asset_class != null && f.authority != null && f.reuse_policy != null,
    )
    .map((f) => ({
      id: f.file_id,
      display_name: f.name,
      url: null,
      asset_class: f.asset_class,
      authority: f.authority,
      reuse_policy: f.reuse_policy,
      // Populated downstream by stageStrictReuseAssets when the run dir
      // exists (i.e. inside real-step-executor before buildPrompt).
      staged_path: null as string | null,
    }));

  const facts = snap.activeFacts.map((f) => ({ id: f.id, category: f.category, fact: f.fact }));

  const precedence_trace =
    snap.precedence.length > 0
      ? snap.precedence.map((p) => `#${p.rank} ${p.kind}${p.ref ? `:${p.ref}` : ""}`).join(" > ")
      : null;

  const selected_consistency_asset = snap.selectedAsset
    ? { name: snap.selectedAsset.name, version_number: snap.selectedAsset.version_number }
    : null;

  return { assets, facts, precedence_trace, selected_consistency_asset };
}

async function loadSemanticFiles(
  pool: PgPool,
  teamId: string,
  projectId: string,
  limit: number,
): Promise<ProjectFileSemanticEntry[]> {
  const res = await pool.query<{
    file_id: string;
    name: string;
    kind: string;
    mime_type: string | null;
    size_bytes: number | null;
    asset_class: AssetClass | null;
    authority: AssetAuthority | null;
    reuse_policy: ReusePolicy | null;
    classified_by: ClassifiedBy | null;
  }>(
    `SELECT pf.id AS file_id, pf.name, pf.kind, pf.mime_type, pf.size_bytes,
            pfs.asset_class, pfs.authority, pfs.reuse_policy, pfs.classified_by
       FROM project_files pf
       JOIN projects p ON pf.project_id = p.id
       JOIN project_file_semantics pfs ON pfs.file_id = pf.id
      WHERE pf.project_id = $1 AND p.team_id = $2
        AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
      ORDER BY pf.updated_at DESC
      LIMIT $3`,
    [projectId, teamId, limit],
  );
  return res.rows;
}

async function loadSelectedFiles(
  pool: PgPool,
  teamId: string,
  projectId: string,
  ids: string[],
): Promise<ProjectFileSemanticEntry[]> {
  const res = await pool.query<{
    file_id: string;
    name: string;
    kind: string;
    mime_type: string | null;
    size_bytes: number | null;
    asset_class: AssetClass | null;
    authority: AssetAuthority | null;
    reuse_policy: ReusePolicy | null;
    classified_by: ClassifiedBy | null;
  }>(
    `SELECT pf.id AS file_id, pf.name, pf.kind, pf.mime_type, pf.size_bytes,
            pfs.asset_class, pfs.authority, pfs.reuse_policy, pfs.classified_by
       FROM project_files pf
       JOIN projects p ON pf.project_id = p.id
       LEFT JOIN project_file_semantics pfs ON pfs.file_id = pf.id
      WHERE pf.project_id = $1 AND p.team_id = $2
        AND pf.id = ANY($3::uuid[])
        AND pf.deleted_at IS NULL AND pf.upload_status = 'active'`,
    [projectId, teamId, ids],
  );
  return res.rows;
}

interface LoadAssetArgs {
  consistencyAssetId: string | null;
  consistencyAssetVersionId: string | null;
  warnings: ConsistencyWarning[];
}

async function loadSelectedAsset(
  pool: PgPool,
  teamId: string,
  args: LoadAssetArgs,
): Promise<ConsistencyAssetSelection | null> {
  // Explicit version pin wins (Req 6.2 — snapshot exact version).
  if (args.consistencyAssetVersionId) {
    if (!/^[a-f0-9-]{36}$/.test(args.consistencyAssetVersionId)) {
      args.warnings.push({
        kind: "consistency_asset",
        ref: args.consistencyAssetVersionId,
        reason: "invalid_uuid",
      });
      return null;
    }
    const r = await pool.query<{
      asset_id: string;
      version_id: string;
      version_number: number;
      name: string;
      slug: string;
      is_default: boolean;
      manifest: unknown;
    }>(
      `SELECT cav.asset_id, cav.id AS version_id, cav.version_number,
              ca.name, ca.slug, ca.is_default, cav.manifest
         FROM consistency_asset_versions cav
         JOIN consistency_assets ca ON ca.id = cav.asset_id
        WHERE cav.id = $1 AND ca.team_id = $2 AND ca.deleted_at IS NULL`,
      [args.consistencyAssetVersionId, teamId],
    );
    return mapAssetRow(r.rows[0]) ?? failAsset(args.warnings, args.consistencyAssetVersionId, "not_found");
  }

  // Asset-id pin → use its current_version_id.
  if (args.consistencyAssetId) {
    if (!/^[a-f0-9-]{36}$/.test(args.consistencyAssetId)) {
      args.warnings.push({ kind: "consistency_asset", ref: args.consistencyAssetId, reason: "invalid_uuid" });
      return null;
    }
    const r = await pool.query<{
      asset_id: string;
      version_id: string;
      version_number: number;
      name: string;
      slug: string;
      is_default: boolean;
      manifest: unknown;
    }>(
      `SELECT ca.id AS asset_id, cav.id AS version_id, cav.version_number,
              ca.name, ca.slug, ca.is_default, cav.manifest
         FROM consistency_assets ca
         LEFT JOIN consistency_asset_versions cav ON cav.id = ca.current_version_id
        WHERE ca.id = $1 AND ca.team_id = $2 AND ca.deleted_at IS NULL`,
      [args.consistencyAssetId, teamId],
    );
    const row = r.rows[0];
    if (!row?.version_id) {
      return failAsset(args.warnings, args.consistencyAssetId, "no_current_version");
    }
    return mapAssetRow(row);
  }

  // Fallback: team's default published asset, if any (Req 6.3).
  const r = await pool.query<{
    asset_id: string;
    version_id: string;
    version_number: number;
    name: string;
    slug: string;
    is_default: boolean;
    manifest: unknown;
  }>(
    `SELECT ca.id AS asset_id, cav.id AS version_id, cav.version_number,
            ca.name, ca.slug, ca.is_default, cav.manifest
       FROM consistency_assets ca
       JOIN consistency_asset_versions cav ON cav.id = ca.current_version_id
      WHERE ca.team_id = $1 AND ca.is_default = true
        AND ca.status = 'published' AND ca.deleted_at IS NULL
      LIMIT 1`,
    [teamId],
  );
  return mapAssetRow(r.rows[0]);
}

function mapAssetRow(row: unknown): ConsistencyAssetSelection | null {
  if (!row || typeof row !== "object") return null;
  const r = row as {
    asset_id: string;
    version_id: string;
    version_number: number;
    name: string;
    slug: string;
    is_default: boolean;
    manifest: unknown;
  };
  // §4 #12 JSONB guard.
  const manifest = typeof r.manifest === "string" ? safeParseJson(r.manifest) : (r.manifest ?? null);
  return {
    asset_id: r.asset_id,
    asset_version_id: r.version_id,
    version_number: r.version_number,
    name: r.name,
    slug: r.slug,
    is_default: r.is_default,
    manifest_summary: (manifest as Record<string, unknown> | null) ?? null,
  };
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function failAsset(warnings: ConsistencyWarning[], ref: string, reason: string): null {
  warnings.push({ kind: "consistency_asset", ref, reason });
  return null;
}

async function loadActiveFacts(pool: PgPool, projectId: string, limit: number): Promise<ActiveConsistencyFact[]> {
  const res = await pool.query<{
    id: string;
    scope: "project" | "team";
    category: FactCategory;
    fact: string;
  }>(
    `SELECT id, scope, category, fact
       FROM consistency_profile_facts
      WHERE project_id = $1 AND status = 'active'
      ORDER BY updated_at DESC
      LIMIT $2`,
    [projectId, limit],
  );
  return res.rows;
}

interface BuildPrecedenceArgs {
  designMd: DesignMdResolution;
  selectedFiles: ProjectFileSemanticEntry[];
  selectedAsset: ConsistencyAssetSelection | null;
  activeFacts: ActiveConsistencyFact[];
}

/**
 * Spec §2.2 precedence ordering. Lower rank wins. We don't materialise
 * the user_brief / role_prompt rows — they're owned by the caller — but
 * we reserve their ranks so future readers can extend without renumber.
 */
function buildPrecedenceTrace(args: BuildPrecedenceArgs): ConsistencyPrecedenceEntry[] {
  const trace: ConsistencyPrecedenceEntry[] = [];
  // 1: user_brief — caller-owned, not materialised here.
  // 2: pinned/selected files
  for (const f of args.selectedFiles) {
    trace.push({ kind: "selected_files", rank: 2, ref: f.file_id });
  }
  // 3: project DESIGN.md
  const projectMd = args.designMd.chain.find((c) => c.level === "project");
  if (projectMd) trace.push({ kind: "design_md_project", rank: 3, ref: "project" });
  // 4: team DESIGN.md
  const teamMd = args.designMd.chain.find((c) => c.level === "team");
  if (teamMd) trace.push({ kind: "design_md_team", rank: 4, ref: "team" });
  // 5: consistency asset version
  if (args.selectedAsset) {
    trace.push({ kind: "consistency_asset", rank: 5, ref: args.selectedAsset.asset_version_id });
  }
  // 6: active consistency profile facts
  for (const fact of args.activeFacts) {
    trace.push({ kind: "active_fact", rank: 6, ref: fact.id });
  }
  // 7: skills/templates (handled elsewhere). 8: role prompt.
  return trace;
}

/**
 * Render the compact consistency policy + manifest block injected by
 * `buildSystemPrompt`. Pure — caller wraps in a fenced XML tag. Caller
 * is responsible for escaping fence-breakout characters before embedding.
 */
export function renderConsistencyPolicyBlock(snapshot: ConsistencySnapshot): string {
  const lines: string[] = [];
  lines.push("Consistency policy (apply unless the user's brief explicitly overrides):");
  lines.push(
    "- Higher-priority sources win on conflict: brief > pinned files > project DESIGN.md > team DESIGN.md > consistency asset > active facts.",
  );
  lines.push("- Strict-reuse assets (logos, mascots): place/scale/crop only — never redraw, recolour, or substitute.");
  lines.push("- Reference-only assets: learn style/voice/layout from them — do NOT embed or copy verbatim.");
  lines.push(
    "- Record every reused or referenced project file via `record_project_file_usage` (file_id, version_id, phase, role, usage_type).",
  );
  if (snapshot.selectedAsset) {
    const asset = snapshot.selectedAsset;
    lines.push("");
    lines.push(
      `Selected consistency asset: "${asset.name}" v${asset.version_number} (slug=${asset.slug}, version_id=${asset.asset_version_id}).`,
    );
  }
  if (snapshot.semanticFiles.length > 0) {
    lines.push("");
    lines.push("Project files with semantics:");
    for (const f of snapshot.semanticFiles.slice(0, 60)) {
      const id8 = f.file_id.slice(0, 8);
      const cls = f.asset_class ?? "unclassified";
      const auth = f.authority ?? "—";
      const policy = f.reuse_policy ?? "—";
      lines.push(`- ${id8} ${cls}/${auth}/${policy}: ${truncate(f.name, 40)}`);
    }
  }
  if (snapshot.activeFacts.length > 0) {
    lines.push("");
    lines.push("Active consistency facts:");
    for (const fact of snapshot.activeFacts.slice(0, 16)) {
      lines.push(`- (${fact.category}) ${truncate(fact.fact, 200)}`);
    }
  }
  if (snapshot.warnings.length > 0) {
    lines.push("");
    lines.push("Source warnings (recoverable — see UI for details):");
    for (const w of snapshot.warnings) {
      lines.push(`- ${w.kind}${w.ref ? `:${w.ref}` : ""} → ${w.reason}`);
    }
  }
  return lines.join("\n");
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ─────────────────────────────────────────────────────────────────────────
// Shared write helpers — used by both the MCP server (mcp-project-files.ts)
// and the HTTP routes (consistency-facts.ts, project-file-semantics.ts).
// Keeping the SQL on one side of the wall stops the two surfaces from
// drifting on enum names / column lists / status semantics.
// ─────────────────────────────────────────────────────────────────────────

export interface InsertProposedFactArgs {
  pool: PgPool;
  projectId: string;
  scope: "project" | "team";
  category: FactCategory;
  fact: string;
  confidence?: number | null;
  sourceRefs?: Array<{ type: string; id: string }>;
  proposedBy: "user" | "agent";
}

/** Always lands as `status='proposed'` (Req 5.3 — never auto-promote). */
export async function insertProposedFact(args: InsertProposedFactArgs): Promise<string> {
  const r = await args.pool.query<{ id: string }>(
    `INSERT INTO consistency_profile_facts
       (project_id, scope, category, fact, source_refs, confidence, status, proposed_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'proposed', $7)
     RETURNING id`,
    [
      args.projectId,
      args.scope,
      args.category,
      args.fact,
      JSON.stringify(args.sourceRefs ?? []),
      args.confidence ?? null,
      args.proposedBy,
    ],
  );
  const id = r.rows[0]?.id;
  if (!id) throw new Error("insertProposedFact: insert returned no row");
  return id;
}

export interface UpsertSemanticsArgs {
  pool: PgPool;
  fileId: string;
  assetClass: string;
  authority: string;
  reusePolicy: string;
  classifiedBy: "heuristic" | "agent" | "user";
}

export interface SemanticsRow {
  file_id: string;
  asset_class: string;
  authority: string;
  reuse_policy: string;
  classified_by: string;
  classified_at: string;
  metadata: Record<string, unknown>;
  updated_at: string;
}

/**
 * Upsert semantics. User overrides always win — `classified_by='user'` rows
 * are NOT replaced by agent / heuristic writes. The caller decides what
 * `classifiedBy` to set; the WHERE clause governs the precedence.
 */
export async function upsertSemantics(args: UpsertSemanticsArgs): Promise<SemanticsRow | null> {
  const writeBeatsExisting = args.classifiedBy === "user" ? "true" : `project_file_semantics.classified_by <> 'user'`;
  const r = await args.pool.query<SemanticsRow>(
    `INSERT INTO project_file_semantics (file_id, asset_class, authority, reuse_policy, classified_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (file_id) DO UPDATE
       SET asset_class = EXCLUDED.asset_class,
           authority = EXCLUDED.authority,
           reuse_policy = EXCLUDED.reuse_policy,
           classified_by = EXCLUDED.classified_by,
           updated_at = now()
       WHERE ${writeBeatsExisting}
     RETURNING file_id, asset_class, authority, reuse_policy, classified_by,
               classified_at, metadata, updated_at`,
    [args.fileId, args.assetClass, args.authority, args.reusePolicy, args.classifiedBy],
  );
  return r.rows[0] ?? null;
}
