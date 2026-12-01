/**
 * Gallery share links and preview thumbnails: which source a gallery item
 * previews (a v2 share link or a legacy run), and the fire-and-forget
 * screenshot that becomes the item's thumbnail. A share-link item is shot from
 * its own frozen copy read from disk, so its source page never has to be
 * public. Shared by the gallery routes and the agent's Trends submission tool.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { galleryItemMayUseRun } from "@/api/lib/gallery-run-authority.ts";
import { ARTIFACT_PHASE } from "@/artifact-phase-names.ts";
import type { PgPool } from "@/db/pool.ts";
import { galleryFrozenContentUrl } from "@/gallery-publish/config.ts";
import { ARTIFACT_PATHS, createLogger } from "@/shared/index.ts";
import { createArtifactDiskServer } from "@/tools/browser/artifact-disk-server.ts";
import { capturePageScreenshot } from "@/tools/page-screenshot.ts";
import { resolvePreviewSource } from "../lib/gallery-preview-source.ts";
import { parseGalleryUploadUrl } from "./gallery-upload.ts";

const log = createLogger("gallery");
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

/** A local raw-render URL plus the only internal prefix that render may load. */
interface LocalRenderTarget {
  url: string;
  allowedInternalPrefix: string;
}

function localOrigin(): string {
  return `http://localhost:${process.env.PORT || "3000"}`;
}

/**
 * Local raw-render URL of a frozen copy's page. The artifact route never
 * serves a copy over HTTP; the capture reads it from disk and may load nothing
 * outside that one copy.
 */
export function frozenCopyRenderTarget(itemId: string, bundleDigest: string, entryPath: string): LocalRenderTarget {
  const url = `${localOrigin()}${galleryFrozenContentUrl(itemId, bundleDigest, entryPath)}`;
  const allowedInternalPrefix = `${localOrigin()}${galleryFrozenContentUrl(itemId, bundleDigest, "")}`;
  return { url, allowedInternalPrefix };
}

/** The copy a thumbnail is shot from: the active publish when it is ready, else the latest ready one (a pending submission). */
async function resolveFrozenCopyTarget(pool: PgPool, itemId: string): Promise<LocalRenderTarget | null> {
  const { rows } = await pool.query<{ manifest_hash: string; entry_path: string }>(
    `SELECT gp.manifest_hash, gp.entry_path
       FROM gallery_publishes gp
       JOIN gallery_items gi ON gi.id = gp.gallery_item_id
      WHERE gp.gallery_item_id = $1 AND gp.status = 'ready' AND gp.manifest_hash IS NOT NULL
      ORDER BY (gp.id = gi.active_publish_id) DESC, gp.seq DESC
      LIMIT 1`,
    [itemId],
  );
  const row = rows[0];
  return row ? frozenCopyRenderTarget(itemId, row.manifest_hash, row.entry_path) : null;
}

/**
 * A gallery item should get a (re)screenshot when it has no thumbnail yet but
 * has a previewable source — a resolved run or a submitted page URL. Items with
 * neither (admin-added title-only entries) are genuinely "No preview" and are
 * left alone so we don't schedule pointless captures.
 */
export function needsThumbnail(item: {
  thumbnailUrl?: string | null;
  runId?: string | null;
  submittedUrl?: string | null;
}): boolean {
  if (item.thumbnailUrl) return false;
  if (parseGalleryUploadUrl(item.submittedUrl)) return false;
  return Boolean(item.runId || item.submittedUrl);
}

/**
 * Resolve a legacy run to its local artifact render URL, or null if no artifact
 * HTML exists on disk yet. Never falls back to the external/auth-walled page URL:
 * a missing artifact means "defer and retry", not "screenshot the login screen".
 */
function resolveRunArtifactTarget(runId: string): LocalRenderTarget | null {
  const runDir = resolve(ARTIFACTS_DIR, runId);
  for (const phase of [ARTIFACT_PHASE.UI_DESIGN, "design", ARTIFACT_PHASE.REVISION_EDIT]) {
    if (existsSync(resolve(runDir, phase, ARTIFACT_PATHS.INDEX_HTML))) {
      const allowedInternalPrefix = `${localOrigin()}/artifacts/${runId}/`;
      return { url: `${allowedInternalPrefix}${phase}/${ARTIFACT_PATHS.INDEX_HTML}`, allowedInternalPrefix };
    }
  }
  log.warn("no artifact HTML found for run", { runId });
  return null;
}

/**
 * Fire-and-forget: screenshot the item's real generated page (raw local render,
 * never the external share wrapper or an auth wall) and update its thumbnail.
 * v2 share-links are shot from their frozen copy read from disk (no copy yet →
 * skip; the list backfill retries later); legacy runs from their local
 * artifact HTML.
 */
export function scheduleScreenshot(pool: PgPool, itemId: string, submittedUrl: string, runId?: string | null): void {
  const source = resolvePreviewSource({ runId, submittedUrl });
  if (!source) return;
  const outputPath = resolve(ARTIFACTS_DIR, "gallery", `${itemId}.jpg`);
  const thumbnailUrl = `/artifacts/gallery/${itemId}.jpg`;

  (async () => {
    let target: LocalRenderTarget | null = null;
    if (source.kind === "session") {
      target = await resolveFrozenCopyTarget(pool, itemId);
      if (!target) {
        log.info("skip screenshot: no frozen copy yet", { itemId });
        return;
      }
    } else {
      if (!(await galleryItemMayUseRun(pool, itemId, source.runId))) {
        log.info("skip screenshot: run not viewable by the item's submitter", { itemId, runId: source.runId });
        return;
      }
      target = resolveRunArtifactTarget(source.runId);
    }
    if (!target) return;

    const ok = await capturePageScreenshot(target.url, outputPath, {
      allowedInternalPrefix: target.allowedInternalPrefix,
      serveAllowedInternal: createArtifactDiskServer(),
    });
    if (ok) {
      await pool.query(
        `UPDATE gallery_items
            SET thumbnail_url = $1
          WHERE id = $2
            AND (thumbnail_url IS NULL OR thumbnail_url NOT LIKE '/trends/' || id::text || '/uploads/%')`,
        [thumbnailUrl, itemId],
      );
      thumbnailAttempts.delete(itemId);
      log.info("thumbnail updated", { itemId, thumbnailUrl });
    }
  })().catch((err) => {
    log.error("screenshot schedule failed", { itemId, error: String(err) });
  });
}

// Bound how often a single item is re-attempted, so listing endpoints can lazily
// backfill missing thumbnails (retrying once an artifact appears) without firing
// a fresh capture on every page load for an item that can't be shot yet.
const THUMBNAIL_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const thumbnailAttempts = new Map<string, number>();

/** Fire-and-forget thumbnail backfill for a listed item that is missing one. */
export function maybeBackfillThumbnail(
  pool: PgPool,
  item: { id: string; thumbnailUrl?: string | null; runId?: string | null; submittedUrl?: string | null },
): void {
  if (!needsThumbnail(item)) return;
  const last = thumbnailAttempts.get(item.id) ?? 0;
  if (Date.now() - last < THUMBNAIL_RETRY_COOLDOWN_MS) return;
  thumbnailAttempts.set(item.id, Date.now());
  scheduleScreenshot(pool, item.id, item.submittedUrl ?? "", item.runId ?? null);
}
