import { upsertSemantics } from "@/consistency/consistency-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AssetAuthority, AssetClass, ReusePolicy } from "@/shared/types/consistency.ts";

const log = createLogger("folder-heuristic");

export interface FolderHeuristic {
  asset_class: AssetClass;
  authority: AssetAuthority;
  reuse_policy: ReusePolicy;
}

/**
 * Folder-name → default asset semantics per F09 spec §2.3.
 *
 * Pure function with regex patterns that mirror the UI's
 * `inferFolderHeuristic` (`ui/src/components/consistency/FolderHeuristicPreview.tsx`).
 * Drift here means the upload preview shows one classification but the row
 * is stored as another — strict-reuse gates silently miss assets in folders
 * like `bg_images` or `bg-image`. Parity is enforced by tests in both
 * tree-sides.
 *
 * Used in three places:
 *   1. mcp-project-files.ts — runtime fallback when an agent reads a file
 *      without persisted semantics.
 *   2. files routes (upload/move) — auto-persist the heuristic row when
 *      a file lands in a recognised folder, gated on absence of an
 *      existing user override.
 *   3. UI preview before upload (mirror impl).
 */
export function classifyByFolderName(folderName: string | null): FolderHeuristic {
  const name = (folderName ?? "").trim();
  if (/^logos?$/i.test(name)) {
    return { asset_class: "logo", authority: "strict_reuse", reuse_policy: "strict_reuse" };
  }
  if (/^fonts?$/i.test(name)) {
    return { asset_class: "font", authority: "canonical", reuse_policy: "reusable" };
  }
  if (/^colou?rs?$/i.test(name)) {
    return { asset_class: "color_palette", authority: "canonical", reuse_policy: "reusable" };
  }
  if (/^bg[\s_-]?images?$/i.test(name) || /^backgrounds?$/i.test(name)) {
    return { asset_class: "background_image", authority: "reference_only", reuse_policy: "reference_only" };
  }
  if (/^banners?$/i.test(name)) {
    return { asset_class: "banner", authority: "reference_only", reuse_policy: "reference_only" };
  }
  if (/^graphics?$/i.test(name)) {
    return { asset_class: "graphic", authority: "inspiration", reuse_policy: "ask_first" };
  }
  if (/^(presentations?|decks?)$/i.test(name)) {
    return { asset_class: "presentation_pdf", authority: "reference_only", reuse_policy: "reference_only" };
  }
  return { asset_class: "other", authority: "inspiration", reuse_policy: "ask_first" };
}

/**
 * Heuristic match is informative only when the folder maps to something
 * other than the catch-all "other"/"ask_first" pair. Callers that want to
 * persist a row should gate on this — random folder names should NOT
 * write low-information rows that block later user overrides.
 */
export function isInformativeHeuristic(h: FolderHeuristic): boolean {
  return h.asset_class !== "other";
}

/**
 * Auto-persist a heuristic-derived semantics row for a file when its
 * parent folder name matches the F09 spec table. Called from the upload
 * + move API handlers so the row is durably visible to the resolver
 * (and admin /consistency surfaces) instead of only being a runtime
 * computation inside the project_files MCP tool.
 *
 * `classified_by='heuristic'` means user/agent overrides win — `upsertSemantics`
 * has the WHERE clause that keeps `classified_by='user'` rows untouched.
 *
 * Best-effort: any DB error is logged but does not propagate. Upload
 * success must not depend on the consistency layer being healthy.
 */
export async function persistHeuristicForFile(
  pool: PgPool,
  fileId: string,
  parentFolderId: string | null,
): Promise<FolderHeuristic | null> {
  try {
    // File at root (parentFolderId === null): no folder name to classify.
    // Drop any prior classified_by='heuristic' row so a move from Logo/ →
    // root downgrades the file. Same downgrade logic as a non-canonical
    // folder move below; the parent-null and parent-non-canonical cases
    // are the same physical scenario from the resolver's point of view.
    if (!parentFolderId) {
      await pool.query(
        `DELETE FROM project_file_semantics
          WHERE file_id = $1 AND classified_by = 'heuristic'`,
        [fileId],
      );
      return null;
    }
    const folderRes = await pool.query<{ name: string }>(
      `SELECT name FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
      [parentFolderId],
    );
    const folderName = folderRes.rows[0]?.name ?? null;
    const heuristic = classifyByFolderName(folderName);
    if (!isInformativeHeuristic(heuristic)) {
      // Move into a non-canonical folder (e.g. Logo/ → General/). If a
      // prior heuristic row exists, it would otherwise stay strict_reuse
      // and keep injecting the file as a logo into every run. Drop any
      // existing classified_by='heuristic' row so the resolver stops
      // seeing it. User overrides (classified_by='user') are preserved
      // by the WHERE clause.
      await pool.query(
        `DELETE FROM project_file_semantics
          WHERE file_id = $1 AND classified_by = 'heuristic'`,
        [fileId],
      );
      return null;
    }
    await upsertSemantics({
      pool,
      fileId,
      assetClass: heuristic.asset_class,
      authority: heuristic.authority,
      reusePolicy: heuristic.reuse_policy,
      classifiedBy: "heuristic",
    });
    log.debug("persisted heuristic semantics", {
      file_id: fileId,
      folder: folderName,
      asset_class: heuristic.asset_class,
    });
    return heuristic;
  } catch (err) {
    log.warn("persistHeuristicForFile failed (non-fatal)", {
      file_id: fileId,
      parent_folder_id: parentFolderId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
