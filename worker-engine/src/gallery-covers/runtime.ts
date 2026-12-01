import type { PgPool } from "@/db/pool.ts";
import { galleryFrozenContentDir, loadGalleryPublishConfig } from "@/gallery-publish/config.ts";
import type { SandboxBackend } from "@/sandbox/backend.ts";
import { VercelSandboxBackend } from "@/sandbox/backends/vercel.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { parseGalleryCoverEntryPath } from "./composition.ts";
import { GalleryCoverRenderError } from "./renderer.ts";
import type { GalleryCoverRenderJob } from "./types.ts";
import { createVercelGalleryCoverRenderer } from "./vercel-renderer.ts";
import { createGalleryCoverWorker, type GalleryCoverWorkerHandle } from "./worker.ts";

export async function resolveGalleryCoverSource(
  pool: Pick<PgPool, "query">,
  job: GalleryCoverRenderJob,
  publishRoot = loadGalleryPublishConfig().publishRoot,
): Promise<{
  frozenContentDir: string;
  entryPath: string;
  files: Array<{ relativePath: string; sizeBytes: number; sha256: string }>;
}> {
  const result = await pool.query<{
    entry_path: string | null;
    active_publish_id: string | null;
    publish_status: string | null;
    publish_item_id: string | null;
    publish_manifest_hash: string | null;
  }>(
    `SELECT gp.entry_path, gi.active_publish_id, gp.status AS publish_status,
            gp.gallery_item_id AS publish_item_id, gp.manifest_hash AS publish_manifest_hash
       FROM gallery_cover_renders r
       JOIN gallery_items gi ON gi.id = r.gallery_item_id
       LEFT JOIN gallery_publishes gp ON gp.id = r.source_publish_id
      WHERE r.id = $1 AND r.gallery_item_id = $2 AND r.source_publish_id = $3
        AND r.manifest_hash = $4 AND r.render_spec_version = $5
        AND r.status = 'running' AND gi.id = $2
      LIMIT 1`,
    [job.id, job.galleryItemId, job.sourcePublishId, job.manifestHash, job.renderSpecVersion],
  );
  const row = result.rows[0];
  if (!row) throw new GalleryCoverRenderError("source_unavailable");
  if (row.active_publish_id !== job.sourcePublishId) throw new GalleryCoverRenderError("source_superseded");
  if (
    row.publish_status !== "ready" ||
    row.publish_item_id !== job.galleryItemId ||
    row.publish_manifest_hash !== job.manifestHash ||
    !row.entry_path
  ) {
    throw new GalleryCoverRenderError("source_unavailable");
  }
  let entryPath: string;
  try {
    entryPath = parseGalleryCoverEntryPath(row.entry_path);
  } catch (error) {
    throw new GalleryCoverRenderError("source_unavailable", error);
  }
  const manifest = await pool.query<{ relative_path: string; size_bytes: string | number; sha256: string }>(
    `SELECT relative_path, size_bytes, sha256
       FROM gallery_publish_files
      WHERE gallery_publish_id = $1
      ORDER BY relative_path`,
    [job.sourcePublishId],
  );
  const files = manifest.rows.map((file) => ({
    relativePath: file.relative_path,
    sizeBytes: Number(file.size_bytes),
    sha256: file.sha256,
  }));
  if (!files.length) throw new GalleryCoverRenderError("source_unavailable");
  return {
    frozenContentDir: galleryFrozenContentDir(publishRoot, job.galleryItemId, job.manifestHash),
    entryPath,
    files,
  };
}

export function createGalleryCoverRuntime(args: {
  pool: PgPool;
  useVercelSandbox: boolean;
  sandboxBaseSnapshotId: string | null;
  backend?: SandboxBackend;
  storage?: StorageDriver;
}): GalleryCoverWorkerHandle | null {
  if (!args.useVercelSandbox || !args.sandboxBaseSnapshotId) return null;
  const storage = args.storage ?? getStorageDriver();
  return createGalleryCoverWorker({
    pool: args.pool,
    storage,
    renderer: createVercelGalleryCoverRenderer({
      backend: args.backend ?? new VercelSandboxBackend(),
      snapshotId: args.sandboxBaseSnapshotId,
    }),
    resolveSource: (job) => resolveGalleryCoverSource(args.pool, job),
  });
}
