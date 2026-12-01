/**
 * DESIGN.md resolution chain — FINAL-PLAN §3.5.3.
 *
 * Each project may override or extend the team-scoped DESIGN.md. v1
 * supports two levels: team → project. Folder-scoped overrides (v2) are
 * modelled in the chain shape so consumers don't break when v2 adds the
 * third level — `resolveDesignMdChain` returns `chain[]` ordered from
 * most-specific (first) to least-specific (last).
 *
 * Read path reads `teams.design_md` (global) + `project_files` rows with
 * `kind='design_md'` for the project. The partial unique index on
 * migration 056 guarantees at most one design_md per (project, folder)
 * scope, so "find the project design_md" is a bounded query.
 */

import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";

export type DesignMdLevel = "team" | "project" | "folder";

export interface DesignMdSource {
  level: DesignMdLevel;
  /** Full DESIGN.md content merged into the agent prompt. */
  content: string;
  /** ISO timestamp of the last write to this source. */
  updated_at: string;
  /** Opaque version identifier for If-Match concurrent-edit gate (§3.3.6). */
  etag: string;
}

export interface DesignMdResolution {
  /** Effective merged content for the agent prompt. */
  effective: string;
  /** The chain of sources, most-specific first. v1 sees at most [project, team]. */
  chain: DesignMdSource[];
}

export interface ResolveDesignMdArgs {
  pool: PgPool;
  /** Optional storage driver — when provided, reads project-scope blobs. */
  storage?: StorageDriver;
  teamId: string;
  projectId: string;
  /** v1 ignores this (folder scope is v2). Plumbed so callers don't churn. */
  folderId?: string | null;
}

/**
 * Build the resolution chain. Async because project-scope DESIGN.md may
 * need a storage read to retrieve its body — team-scope DESIGN.md lives
 * in the `teams.design_md` TEXT column, no storage round-trip.
 */
export async function resolveDesignMdChain({
  pool,
  storage,
  teamId,
  projectId,
  folderId,
}: ResolveDesignMdArgs): Promise<DesignMdResolution> {
  const chain: DesignMdSource[] = [];

  // Folder-scoped DESIGN.md (v1.1) — only consulted when the run start
  // payload explicitly named a folder via _folder_id. Most-specific in the
  // chain. Same `kind='design_md'` row shape as project scope, distinguished
  // by `parent_folder_id`.
  if (folderId) {
    const folderRow = await pool.query<{
      id: string;
      storage_path: string | null;
      current_version_id: string | null;
      updated_at: string;
    }>(
      `SELECT pf.id, pf.storage_path, pf.current_version_id, pf.updated_at
       FROM project_files pf
       JOIN projects pr ON pf.project_id = pr.id AND pr.team_id = $3
       WHERE pf.project_id = $1 AND pf.parent_folder_id = $2
         AND pf.kind = 'design_md'
         AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
       LIMIT 1`,
      [projectId, folderId, teamId],
    );
    const folderFile = folderRow.rows[0];
    if (folderFile?.storage_path && storage) {
      const stream = await storage.getStream(folderFile.storage_path);
      const content = await new Response(stream).text();
      chain.push({
        level: "folder",
        content,
        updated_at: folderFile.updated_at,
        etag: folderFile.current_version_id ?? folderFile.id,
      });
    }
  }

  // Project-scoped DESIGN.md (kind='design_md', parent_folder_id IS NULL).
  // current_version_id is the If-Match token.
  const projectRow = await pool.query<{
    id: string;
    storage_path: string | null;
    current_version_id: string | null;
    updated_at: string;
  }>(
    `SELECT pf.id, pf.storage_path, pf.current_version_id, pf.updated_at
     FROM project_files pf
     JOIN projects pr ON pf.project_id = pr.id AND pr.team_id = $2
     WHERE pf.project_id = $1 AND pf.kind = 'design_md' AND pf.parent_folder_id IS NULL
       AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
     LIMIT 1`,
    [projectId, teamId],
  );

  const projectFile = projectRow.rows[0];
  if (projectFile?.storage_path && storage) {
    const stream = await storage.getStream(projectFile.storage_path);
    const content = await new Response(stream).text();
    chain.push({
      level: "project",
      content,
      updated_at: projectFile.updated_at,
      etag: projectFile.current_version_id ?? projectFile.id,
    });
  }

  // Team-scoped DESIGN.md (teams.design_md TEXT). Always consulted as the
  // fallback so a new team without a project DESIGN.md still gets brand.
  // Use teams.updated_at (auto-maintained by trg_teams_updated_at) so the
  // timestamp moves with content edits, not with read time.
  const teamRow = await pool.query<{ design_md: string | null; updated_at: string | null }>(
    `SELECT design_md, updated_at FROM teams WHERE id = $1`,
    [teamId],
  );
  const team = teamRow.rows[0];
  if (team?.design_md) {
    // Content-hash etag instead of length — same-length edits are
    // indistinguishable to optimistic clients otherwise (Codex /review
    // round-5 — 2026-04-22). Truncated SHA-256 matches the project-scope
    // PUT token format in routes/design-md.ts.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(team.design_md));
    const hash = Buffer.from(digest).toString("hex").slice(0, 16);
    chain.push({
      level: "team",
      content: team.design_md,
      updated_at: team.updated_at ?? new Date(0).toISOString(),
      etag: `team-${teamId}-${hash}`,
    });
  }

  // Effective content rule: most-specific wins wholesale (no merging in v1;
  // agents see project DESIGN.md OR team DESIGN.md, not a union). A future
  // v1.5 decision may switch to "project extends team" if research shows
  // agents struggle without that split.
  const effective = chain[0]?.content ?? "";

  return { effective, chain };
}

/**
 * Pure helper: format the resolution chain for agent system prompts.
 * Caller is responsible for wrapping in <project_design_md>...</project_design_md>
 * fences per FINAL-PLAN §3.5.2 injection order.
 */
export function renderDesignMdBlock(resolution: DesignMdResolution): string {
  if (!resolution.effective) return "";
  const sourceLabel = resolution.chain[0]?.level ?? "team";
  return [`<!-- source: ${sourceLabel}-level DESIGN.md -->`, resolution.effective].join("\n");
}

/**
 * Render every source in the DESIGN.md resolution chain, most-specific first.
 * Use this when a tool/prompt needs complete project + team context, not just
 * the effective override.
 */
export function renderDesignMdChainBlocks(resolution: DesignMdResolution): string {
  if (resolution.chain.length === 0) return "";
  return resolution.chain
    .map((source) => [`<!-- source: ${source.level}-level DESIGN.md -->`, source.content].join("\n"))
    .join("\n\n");
}
