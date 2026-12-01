import { randomUUID } from "node:crypto";
import {
  deleteOrEnqueueOrphan,
  GALLERY_IMAGE_UPLOAD_MAX_BYTES,
  GALLERY_VIDEO_UPLOAD_MAX_BYTES,
  readStoredBytes,
  verifyGalleryUpload,
} from "@/api/routes/gallery-upload.ts";
import {
  enqueueSkillCoverRetirement,
  parseSkillCoverUrl,
  type SkillCoverAsset,
  skillCoverPath,
  skillCoverStorageKey,
} from "@/skills/skill-cover.ts";
import {
  GALLERY_ORIGINAL_RETENTION_SECONDS,
  optimizeGalleryMedia,
  type TrendMediaColumnResult,
  type TrendMediaOptimizeDeps,
  UNSUPPORTED_KEEP_REASONS,
} from "./backfill.ts";
import { extractGalleryVideoPoster } from "./video-optimizer.ts";

interface StoredFile {
  key: string;
  url: string;
}

/** Write one optimizer output under a fresh key and verify it like a fresh upload. */
async function storeVerified(
  deps: TrendMediaOptimizeDeps,
  skillId: string,
  bytes: Uint8Array<ArrayBuffer>,
  type: { mime: string; ext: string; maxBytes: number },
): Promise<StoredFile> {
  const asset = { skillId, mediaId: randomUUID(), ext: type.ext };
  const key = skillCoverStorageKey(asset);
  try {
    await deps.storage.put(key, new Blob([bytes]).stream(), { contentType: type.mime, sizeBytes: bytes.byteLength });
    await verifyGalleryUpload(deps.storage, key, type.mime, type.maxBytes);
  } catch (error) {
    await deleteOrEnqueueOrphan(deps.pool, deps.storage, key);
    throw error;
  }
  return { key, url: skillCoverPath(asset) };
}

type CoverOutput = { bytes: Uint8Array<ArrayBuffer>; mime: string; ext: string; maxBytes: number };
type CoverPlan = { served: CoverOutput | null; poster: Uint8Array<ArrayBuffer> | null } | "unsupported";

/** The trend optimizer's encode step; a GIF is never re-encoded and a clip also gets a poster frame. */
async function planCoverOutput(
  deps: TrendMediaOptimizeDeps,
  asset: SkillCoverAsset,
  source: Uint8Array,
  signal?: AbortSignal,
): Promise<CoverPlan> {
  if (asset.ext === "gif") return "unsupported";
  const result = await optimizeGalleryMedia(asset, source, deps, signal);
  if ("fail" in result) throw new Error(`skill cover optimization failed: ${result.fail}`);
  if ("keep" in result && UNSUPPORTED_KEEP_REASONS.has(result.keep)) return "unsupported";
  const maxBytes = asset.kind === "image" ? GALLERY_IMAGE_UPLOAD_MAX_BYTES : GALLERY_VIDEO_UPLOAD_MAX_BYTES;
  const served = "keep" in result ? null : { ...result, maxBytes };
  if (asset.kind === "image") return { served, poster: null };
  const poster = await (deps.extractPoster ?? extractGalleryVideoPoster)(
    served?.bytes ?? source,
    served?.mime ?? asset.mime,
    { signal },
  );
  // A poster cut short by shutdown comes back null; release the job instead of settling it without one.
  signal?.throwIfAborted();
  return { served, poster };
}

/**
 * Give a cover its web copy (and a clip its poster), swapped in one UPDATE only
 * while `cover_url` still names `sourceUrl`, so an author's newer cover wins.
 * The original is retired after the rollback window, an older poster right away;
 * an encoder or storage error throws, so the queue's retry policy applies.
 */
export async function optimizeSkillCover(
  deps: TrendMediaOptimizeDeps,
  job: { skillId: string; sourceUrl: string; signal?: AbortSignal },
): Promise<TrendMediaColumnResult> {
  const { rows } = await deps.pool.query<{ cover_url: string | null }>(`SELECT cover_url FROM skills WHERE id = $1`, [
    job.skillId,
  ]);
  if (!rows[0] || rows[0].cover_url !== job.sourceUrl) return { outcome: "skipped_changed" };
  const asset = parseSkillCoverUrl(job.sourceUrl);
  if (!asset || asset.skillId !== job.skillId.toLowerCase()) return { outcome: "skipped_unsupported" };
  const sourceKey = skillCoverStorageKey(asset);
  const head = await deps.storage.head(sourceKey);
  if (!head) return { outcome: "skipped_unsupported" };
  const source = await readStoredBytes(deps.storage, sourceKey, head.size);

  const plan = await planCoverOutput(deps, asset, source, job.signal);
  if (plan === "unsupported") return { outcome: "skipped_unsupported" };
  const { served, poster } = plan;
  if (!served && !poster) return { outcome: "already_optimized" };

  const written: StoredFile[] = [];
  const discardWritten = async () => {
    for (const file of written) await deleteOrEnqueueOrphan(deps.pool, deps.storage, file.key);
  };
  try {
    if (served) {
      written.push(await storeVerified(deps, asset.skillId, served.bytes, served));
    }
    if (poster) {
      written.push(
        await storeVerified(deps, asset.skillId, poster, {
          mime: "image/webp",
          ext: "webp",
          maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES,
        }),
      );
    }
  } catch (error) {
    await discardWritten();
    throw error;
  }
  const newUrl = served ? written[0]?.url : undefined;
  const posterUrl = poster ? written[written.length - 1]?.url : undefined;

  const client = await deps.pool.connect();
  let swapped = false;
  try {
    await client.query("BEGIN");
    const locked = await client.query<{ cover_url: string | null; cover_poster_url: string | null }>(
      `SELECT cover_url, cover_poster_url FROM skills WHERE id = $1 FOR UPDATE`,
      [job.skillId],
    );
    const current = locked.rows[0];
    if (current && current.cover_url === job.sourceUrl) {
      await client.query(`UPDATE skills SET cover_url = $2, cover_poster_url = $3 WHERE id = $1`, [
        job.skillId,
        newUrl ?? job.sourceUrl,
        posterUrl ?? current.cover_poster_url,
      ]);
      if (newUrl) {
        await enqueueSkillCoverRetirement(client, asset.skillId, job.sourceUrl, {
          delaySeconds: GALLERY_ORIGINAL_RETENTION_SECONDS,
        });
      }
      if (posterUrl && current.cover_poster_url !== posterUrl) {
        await enqueueSkillCoverRetirement(client, asset.skillId, current.cover_poster_url);
      }
      swapped = true;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    await discardWritten();
    throw error;
  } finally {
    client.release();
  }
  if (!swapped) {
    await discardWritten();
    return { outcome: "skipped_changed" };
  }
  return {
    outcome: newUrl ? "optimized" : "already_optimized",
    ...(newUrl ? { newUrl } : {}),
    ...(posterUrl ? { posterUrl } : {}),
  };
}
