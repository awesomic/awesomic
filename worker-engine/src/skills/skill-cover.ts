import { galleryUploadTypeForExt } from "@/api/routes/gallery-upload.ts";
import type { ExploreCardWire } from "@/explore/wire.ts";
import { enqueueStorageCleanup, lockStorageCleanupPath } from "@/video-studio/video-storage-cleanup.ts";

type Queryable = Pick<import("pg").PoolClient, "query">;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const SKILL_COVER_URL = new RegExp(`^/skills/(${UUID})/cover/(${UUID})\\.([a-z0-9]+)$`, "i");
const SKILL_COVER_STORAGE_PREFIX = "gallery/skills/";

export interface SkillCoverAsset {
  skillId: string;
  mediaId: string;
  ext: string;
  mime: string;
  kind: "image" | "video";
}

/**
 * The only cover URL a skill row may hold: `/skills/{skill_id}/cover/{uuid}.{ext}`
 * with an allowlisted gallery upload extension. Ids and extension come back
 * lowercase, so one file is one key whatever case the URL was written in.
 */
export function parseSkillCoverUrl(raw: string | null | undefined): SkillCoverAsset | null {
  if (typeof raw !== "string") return null;
  const match = raw.match(SKILL_COVER_URL);
  const [, skillId, mediaId, rawExt] = match ?? [];
  if (!skillId || !mediaId || !rawExt) return null;
  const ext = rawExt.toLowerCase();
  const type = galleryUploadTypeForExt(ext);
  return type ? { skillId: skillId.toLowerCase(), mediaId: mediaId.toLowerCase(), ext, ...type } : null;
}

export function skillCoverPath(asset: Pick<SkillCoverAsset, "skillId" | "mediaId" | "ext">): string {
  return `/skills/${asset.skillId}/cover/${asset.mediaId}.${asset.ext}`;
}

export function skillCoverStorageKey(asset: Pick<SkillCoverAsset, "skillId" | "mediaId" | "ext">): string {
  return `${SKILL_COVER_STORAGE_PREFIX}${asset.skillId}/${asset.mediaId}.${asset.ext}`;
}

/** Where `putVerifiedUpload` stores and names a new cover for this skill. */
export function skillCoverUploadPaths(skillId: string) {
  return {
    storageKey: (mediaId: string, ext: string) => skillCoverStorageKey({ skillId, mediaId, ext }),
    assetPath: (mediaId: string, ext: string) => skillCoverPath({ skillId, mediaId, ext }),
  };
}

/** The Explore card preview for a skill or prompt: its cover, or none. */
export function skillCoverPreview(coverUrl: string | null, posterUrl: string | null): ExploreCardWire["preview"] {
  const kind = parseSkillCoverUrl(coverUrl)?.kind;
  if (!kind || !coverUrl) return { kind: "none", url: null, poster: null };
  return { kind, url: coverUrl, poster: kind === "video" ? posterUrl : null };
}

/** Commit the deletion of a skill's own cover file with the caller's row change. */
export async function enqueueSkillCoverRetirement(
  client: Queryable,
  skillId: string,
  url: string | null | undefined,
  options: { delaySeconds?: number } = {},
): Promise<void> {
  const asset = parseSkillCoverUrl(url);
  if (!asset || asset.skillId !== skillId.toLowerCase()) return;
  const key = skillCoverStorageKey(asset);
  await lockStorageCleanupPath(client, key);
  await enqueueStorageCleanup(client, [key], options);
}

/** Queue a video cover for its web copy and poster; run in the transaction that sets it. */
export async function enqueueSkillCoverOptimization(
  client: Queryable,
  skillId: string,
  sourceUrl: string,
): Promise<void> {
  await client.query(
    `INSERT INTO gallery_media_optimize_jobs (skill_id, media_column, source_url)
     VALUES ($1, 'cover_url', $2)
     ON CONFLICT (skill_id, source_url) WHERE skill_id IS NOT NULL DO NOTHING`,
    [skillId, sourceUrl],
  );
}
