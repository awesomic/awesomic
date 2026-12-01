/**
 * A skill's optional cover: the author uploads or removes one image or video,
 * and anyone who may read the skill fetches it. Bytes reuse the trend upload
 * path (allowlisted types, size caps, signature sniff, sync WebP for stills);
 * a video, or a still whose sync WebP never ran, is queued for its web copy
 * (`optimizeSkillCover`).
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import type { tryConvertGalleryImageToWebp } from "@/gallery-media/image-optimizer.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { canReadSkill } from "@/skills/skill-access.ts";
import {
  enqueueSkillCoverOptimization,
  enqueueSkillCoverRetirement,
  parseSkillCoverUrl,
  skillCoverPath,
  skillCoverStorageKey,
  skillCoverUploadPaths,
} from "@/skills/skill-cover.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  declaredUploadLength,
  deleteOrEnqueueOrphan,
  GALLERY_UPLOAD_PUBLIC_CACHE_CONTROL,
  type GalleryStorage,
  galleryUploadTypeForMime,
  isStorageSizeOverflow,
  putVerifiedUpload,
  type StoredGalleryUpload,
  serveStoredGalleryAsset,
} from "./gallery-upload.ts";
import { assertSkillEditor, getSkillResponse, type SkillResponse } from "./skills.ts";

function skillKey(pathname: string): string {
  const raw = pathname.match(/^\/skills\/([^/]+)\/cover$/)?.[1];
  if (!raw) throw new NotFoundError("skill", pathname);
  return decodeURIComponent(raw);
}

/** Same rule as editing the skill: a user-created skill, by its creator or a platform admin. */
async function requireCoverEditor(pool: PgPool, key: string, ctx: AuthContext): Promise<SkillResponse> {
  if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to edit skills");
  const skill = await getSkillResponse(pool, key, ctx);
  assertSkillEditor(skill, ctx);
  return skill;
}

/**
 * Point the row at `cover` (or none) in one transaction and retire whatever it
 * named before. The lock makes the retire decision from the committed row, so
 * a concurrent replace never leaks a file or deletes the winner's.
 */
async function swapCover(
  pool: PgPool,
  ctx: AuthContext,
  skillId: string,
  /** `optimizeLater`: still the author's original bytes (any clip, or a still whose upload-time WebP never ran). */
  cover: { url: string; optimizeLater: boolean } | null,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const eligible = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
    if (!eligible.rows[0]) throw new ForbiddenError("Account is not eligible for uploads");
    const locked = await client.query<{ cover_url: string | null; cover_poster_url: string | null }>(
      `SELECT cover_url, cover_poster_url FROM skills WHERE id = $1 FOR UPDATE`,
      [skillId],
    );
    const current = locked.rows[0];
    if (!current) throw new NotFoundError("skill", skillId);
    await client.query(`UPDATE skills SET cover_url = $2, cover_poster_url = NULL, updated_at = now() WHERE id = $1`, [
      skillId,
      cover?.url ?? null,
    ]);
    for (const old of [current.cover_url, current.cover_poster_url]) {
      if (old && old !== cover?.url) await enqueueSkillCoverRetirement(client, skillId, old);
    }
    if (cover?.optimizeLater) await enqueueSkillCoverOptimization(client, skillId, cover.url);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createSkillCoverRoutes({
  pool,
  storage,
  convertImage,
}: {
  pool: PgPool;
  /** Tests pass in-memory storage and a fake encoder, as the trend upload handlers do. */
  storage?: GalleryStorage;
  convertImage?: typeof tryConvertGalleryImageToWebp;
}) {
  const resolveStorage = (): GalleryStorage => storage ?? getStorageDriver();

  async function storeSkillCover(req: Request, ctx: AuthContext): Promise<Response> {
    const skill = await requireCoverEditor(pool, skillKey(new URL(req.url).pathname), ctx);
    const mime = (req.headers.get("Content-Type")?.split(";", 1)[0] ?? "").trim().toLowerCase();
    const metadata = galleryUploadTypeForMime(mime);
    if (!metadata) throw new ValidationError("Unsupported image or video type", { content_type: "unsupported" });
    const declaredLength = declaredUploadLength(req);
    if (declaredLength !== null && declaredLength > metadata.maxBytes) {
      return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
    }
    if (!req.body) throw new ValidationError("Request body required", { body: "required" });

    const driver = resolveStorage();
    let stored: StoredGalleryUpload | null = null;
    try {
      stored = await putVerifiedUpload(
        pool,
        driver,
        req.body,
        {
          itemId: skill.id,
          mime,
          metadata,
          declaredLength,
          paths: skillCoverUploadPaths(skill.id),
        },
        convertImage,
      );
      await swapCover(pool, ctx, skill.id, { url: stored.assetPath, optimizeLater: stored.optimizeLater });
    } catch (error) {
      if (stored) await deleteOrEnqueueOrphan(pool, driver, stored.key);
      if (isStorageSizeOverflow(error)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: metadata.maxBytes }, 413);
      }
      throw error;
    }
    return jsonResponse({ skill: await getSkillResponse(pool, skill.id, ctx) });
  }

  /**
   * A refused upload's 400 also carries its machine-readable `fields` codes,
   * which the shared error handler drops, so the cover picker can say exactly
   * what was wrong (type, bytes, length) without parsing message text.
   */
  async function putSkillCover(req: Request, ctx: AuthContext): Promise<Response> {
    try {
      return await storeSkillCover(req, ctx);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return jsonResponse({ ...error.toJSON(), fields: error.fields }, error.statusCode);
    }
  }

  async function deleteSkillCover(req: Request, ctx: AuthContext): Promise<Response> {
    const skill = await requireCoverEditor(pool, skillKey(new URL(req.url).pathname), ctx);
    await swapCover(pool, ctx, skill.id, null);
    return jsonResponse({ skill: await getSkillResponse(pool, skill.id, ctx) });
  }

  /**
   * Serve a cover only when the path is the row's current cover or poster.
   * Anything else, and any skill the caller may not read, is a 404 (never
   * 403), so a private skill id leaks nothing.
   */
  async function getSkillCoverAsset(req: Request, ctx: AuthContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    const asset = parseSkillCoverUrl(pathname);
    if (!asset) throw new NotFoundError("Skill cover", pathname);
    const result = await pool.query<{
      cover_url: string | null;
      cover_poster_url: string | null;
      created_by: string | null;
      owner_team_id: string | null;
      status: string;
      visibility: string;
    }>(
      `SELECT cover_url, cover_poster_url, created_by::text, owner_team_id::text, status, visibility
         FROM skills WHERE id = $1`,
      [asset.skillId],
    );
    const row = result.rows[0];
    const path = skillCoverPath(asset);
    if (!row || (row.cover_url !== path && row.cover_poster_url !== path)) {
      throw new NotFoundError("Skill cover", pathname);
    }
    const published = row.status === "active" && (row.visibility === "public" || row.visibility === "community");
    if (!published && !(ctx.userId && canReadSkill(row, { userId: ctx.userId, teamId: ctx.teamId }))) {
      throw new NotFoundError("Skill cover", pathname);
    }
    const response = await serveStoredGalleryAsset(req, resolveStorage(), skillCoverStorageKey(asset), {
      mime: asset.mime,
      cacheControl: published ? GALLERY_UPLOAD_PUBLIC_CACHE_CONTROL : "private, no-store",
    });
    if (!response) throw new NotFoundError("Skill cover", pathname);
    return response;
  }

  return { putSkillCover, deleteSkillCover, getSkillCoverAsset };
}
