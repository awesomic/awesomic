import {
  listGalleryCategories,
  listGalleryCategoryOptions,
  readGalleryCategory,
} from "@/api/lib/gallery-categories.ts";
import { GALLERY_ACTIVE_COPY_READY_SQL } from "@/api/lib/gallery-public-item-query.ts";
import { resolveViewableRunId } from "@/api/lib/gallery-run-authority.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  normalizeGalleryTags,
  readGalleryMetadataJsonb,
  readGalleryTagsJsonb,
  validateGalleryMetadata,
} from "@/gallery-catalog/metadata.ts";
import { MAX_TREND_MODELS, normalizeTrendModels } from "@/gallery-catalog/models.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import {
  enqueueGalleryItemUploadsRetirement,
  enqueueGalleryUploadRetirement,
  GALLERY_RETURN_TO_REVIEW_SQL,
  parseGalleryUploadUrl,
} from "./gallery-upload.ts";

/**
 * The `models` a trend author names on submit or edit, in stored form. Known
 * ids and aliases (`claude` → its catalog id) are kept; unknown ids are
 * dropped rather than refused, so retiring a catalog row never blocks an
 * author from editing a title on a trend that still carries it. A non-list or
 * more than MAX_TREND_MODELS entries is a 400 on the `models` field.
 */
export function parseTrendModelsField(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("Models must be a list of model ids", { models: "must be an array" });
  }
  if (value.length > MAX_TREND_MODELS) {
    throw new ValidationError(`A trend can name at most ${MAX_TREND_MODELS} models`, {
      models: `at most ${MAX_TREND_MODELS}`,
    });
  }
  return normalizeTrendModels(value);
}

export interface GallerySubmissionHandlerDeps {
  pool: PgPool;
  mapItemRow: (row: Record<string, unknown>) => unknown;
  parseJsonBody: (req: Request) => Promise<Record<string, unknown>>;
  readBodyField: (obj: Record<string, unknown>, snakeKey: string, camelKey: string) => unknown;
  hasBodyField: (obj: Record<string, unknown>, snakeKey: string, camelKey: string) => boolean;
  onSourceChanged: (itemId: string, submittedUrl: string, runId: string | null) => void;
}

export function createGallerySubmissionHandlers({
  pool,
  mapItemRow,
  parseJsonBody,
  readBodyField,
  hasBodyField,
  onSourceChanged,
}: GallerySubmissionHandlerDeps) {
  /** GET /me/submissions — the authenticated user's submitted assets. */
  async function handleListMySubmissions(_req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const result = await pool.query(
      `SELECT gi.*,
              su.name AS submitted_by_name, su.avatar_url AS author_avatar_url,
              TRUE AS author_profile_public, su.disabled AS author_disabled,
              ${GALLERY_ACTIVE_COPY_READY_SQL} AS active_copy_ready,
              active_cover.id AS active_cover_render_id,
              active_cover.status AS active_cover_render_status,
              active_cover.generation AS active_cover_generation
         FROM gallery_items gi
         LEFT JOIN users su ON su.id = gi.submitted_by
         LEFT JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
         LEFT JOIN gallery_cover_renders active_cover
           ON active_cover.id = gi.active_cover_render_id
          AND active_cover.gallery_item_id = gi.id
          AND active_cover.status = 'ready'
          AND active_cover.source_publish_id = gi.active_publish_id
        WHERE gi.submitted_by = $1
        ORDER BY gi.created_at DESC`,
      [ctx.userId],
    );
    const categoryOptions = await listGalleryCategoryOptions(pool);
    return jsonResponse({
      items: result.rows.map(mapItemRow),
      categories: categoryOptions.map((option) => option.slug),
      categoryOptions,
    });
  }

  /** GET /me/submissions/:id — the owner's own submission in any review state. */
  async function handleGetMySubmission(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const result = await pool.query(
      `SELECT gi.*,
              su.name AS submitted_by_name, su.avatar_url AS author_avatar_url,
              TRUE AS author_profile_public, su.disabled AS author_disabled,
              ${GALLERY_ACTIVE_COPY_READY_SQL} AS active_copy_ready
         FROM gallery_items gi
         LEFT JOIN users su ON su.id = gi.submitted_by
         LEFT JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
        WHERE gi.id = $1 AND gi.submitted_by = $2`,
      [itemId, ctx.userId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("Submission", itemId);
    return jsonResponse({ item: mapItemRow(row) });
  }

  /** PATCH /me/submissions/:id — owner metadata and source-link edits. */
  async function handleUpdateMySubmission(req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const obj = await parseJsonBody(req);
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      const eligible = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
      if (!eligible.rows[0]) throw new ForbiddenError("Account is not eligible for submission updates");
      const locked = await client.query<{
        submitted_url: string | null;
        title: string;
        category: string;
        tags: unknown;
        metadata: unknown;
        thumbnail_url: string | null;
        thumbnail_auto_poster: boolean;
      }>(
        `SELECT submitted_url, title, category, tags, metadata, thumbnail_url, thumbnail_auto_poster
           FROM gallery_items
          WHERE id = $1 AND submitted_by = $2
          FOR UPDATE`,
        [itemId, ctx.userId],
      );
      const currentItem = locked.rows[0];
      if (!currentItem) throw new NotFoundError("Submission", itemId);
      const setClauses: string[] = [];
      const values: unknown[] = [];
      let paramIndex = 1;
      let changedSubmittedUrl: string | null = null;
      let sourceChanged = false;
      // The cabinet sends its whole draft on every save, so only a value that
      // actually differs from the reviewed one counts as a content edit.
      let contentChanged = false;

      if (hasBodyField(obj, "submitted_url", "submittedUrl")) {
        const raw = readBodyField(obj, "submitted_url", "submittedUrl");
        const submittedUrl = typeof raw === "string" ? raw.trim() : "";
        if (!submittedUrl) {
          throw new ValidationError("A submitted URL is required", { submitted_url: "required" });
        }
        if (parseGalleryUploadUrl(submittedUrl)) {
          throw new ValidationError("Uploaded media must use the upload flow", { submitted_url: "unsupported" });
        }
        try {
          const parsed = new URL(submittedUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported scheme");
        } catch {
          throw new ValidationError("Submitted URL must be a valid http(s) URL", {
            submitted_url: "must be a valid http(s) URL",
          });
        }

        // Read through the same owner predicate used by the write so a caller
        // cannot probe or mutate another user's submission. The source change
        // decision is made before constructing the atomic invalidation update.
        sourceChanged = currentItem.submitted_url !== submittedUrl;
        changedSubmittedUrl = sourceChanged ? submittedUrl : null;

        if (sourceChanged) {
          // Only a run the owner may view, so the public thumbnail never shows another user's run.
          const runId = await resolveViewableRunId(pool, ctx, submittedUrl);
          setClauses.push(
            `submitted_url = $${paramIndex++}`,
            `run_id = $${paramIndex++}`,
            GALLERY_RETURN_TO_REVIEW_SQL,
            "active_cover_render_id = NULL",
            // Keep an author-uploaded still, but not when it IS the old upload
            // being retired (image submissions use one file for both): that
            // file is about to be deleted, so the screenshot must replace it.
            // SET expressions read the pre-update row, so this is the old URL.
            // A poster frame of the old clip is never kept either.
            `thumbnail_url = CASE
               WHEN thumbnail_url LIKE '/trends/' || id::text || '/uploads/%'
                AND thumbnail_url IS DISTINCT FROM submitted_url
                AND NOT thumbnail_auto_poster THEN thumbnail_url
               ELSE NULL
             END`,
            "thumbnail_auto_poster = FALSE",
          );
          values.push(submittedUrl, runId);
        } else {
          // Treat resubmitting the current URL as a valid no-op field update so
          // cabinet forms can send their complete draft without forcing a title
          // or category change. Publication state remains untouched.
          setClauses.push(`submitted_url = $${paramIndex++}`);
          values.push(submittedUrl);
        }
      }

      if (Object.hasOwn(obj, "title")) {
        const title = typeof obj.title === "string" ? obj.title.trim() : "";
        if (!title) throw new ValidationError("Title cannot be empty", { title: "required" });
        setClauses.push(`title = $${paramIndex++}`);
        values.push(title);
        if (title !== currentItem.title) contentChanged = true;
      }
      if (Object.hasOwn(obj, "category")) {
        const categories = await listGalleryCategories(pool);
        // Preserve a legacy/custom category when the owner resubmits it, even
        // after the category has disappeared from the published catalog.
        const category = readGalleryCategory(obj.category, [...categories, currentItem.category]);
        setClauses.push(`category = $${paramIndex++}`);
        values.push(category);
        if (category !== currentItem.category) contentChanged = true;
      }
      if (Object.hasOwn(obj, "tags")) {
        const tags = normalizeGalleryTags(obj.tags);
        setClauses.push(`tags = $${paramIndex++}::jsonb`);
        values.push(JSON.stringify(tags));
        if (!Bun.deepEquals(tags, readGalleryTagsJsonb(currentItem.tags))) contentChanged = true;
      }
      if (Object.hasOwn(obj, "metadata")) {
        const metadata = validateGalleryMetadata(obj.metadata);
        setClauses.push(`metadata = $${paramIndex++}::jsonb`);
        values.push(JSON.stringify(metadata));
        if (!Bun.deepEquals(metadata, readGalleryMetadataJsonb(currentItem.metadata))) contentChanged = true;
      }
      // Models are attribution, not public copy the reviewer approved, so an
      // edit stays live instead of returning to review.
      if (Object.hasOwn(obj, "models")) {
        setClauses.push(`models = $${paramIndex++}::jsonb`);
        values.push(JSON.stringify(parseTrendModelsField(obj.models)));
      }
      if (setClauses.length === 0) throw new ValidationError("No valid fields to update");
      // Text the public reads goes through moderation like a new cover does.
      // A source change already carries the same reset.
      if (contentChanged && !sourceChanged) setClauses.push(GALLERY_RETURN_TO_REVIEW_SQL);
      values.push(itemId, ctx.userId);
      if (sourceChanged) {
        await enqueueGalleryUploadRetirement(client, currentItem.submitted_url);
        if (currentItem.thumbnail_auto_poster && currentItem.thumbnail_url !== currentItem.submitted_url) {
          await enqueueGalleryItemUploadsRetirement(client, itemId, [currentItem.thumbnail_url]);
        }
      }
      const result = await client.query(
        `UPDATE gallery_items SET ${setClauses.join(", ")}
         WHERE id = $${paramIndex} AND submitted_by = $${paramIndex + 1}
         RETURNING *`,
        values,
      );
      const item = result.rows[0] as Record<string, unknown> | undefined;
      if (!item) throw new NotFoundError("Submission", itemId);
      await client.query("COMMIT");
      committed = true;
      if (sourceChanged && changedSubmittedUrl) {
        onSourceChanged(itemId, changedSubmittedUrl, (item.run_id as string | null) ?? null);
      }
      return jsonResponse({ item: mapItemRow(item) });
    } catch (error) {
      if (!committed) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** DELETE /me/submissions/:id — the owner withdraws an unpublished submission. */
  async function handleWithdrawMySubmission(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const eligible = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
      if (!eligible.rows[0]) throw new ForbiddenError("Account is not eligible for submission updates");
      const current = await client.query<{
        submitted_url: string | null;
        thumbnail_url: string | null;
        motion_url: string | null;
        is_published: boolean;
      }>(
        `SELECT submitted_url, thumbnail_url, motion_url, is_published
           FROM gallery_items
          WHERE id = $1 AND submitted_by = $2
          FOR UPDATE`,
        [itemId, ctx.userId],
      );
      const item = current.rows[0];
      if (!item) throw new NotFoundError("Submission", itemId);
      if (item.is_published) {
        throw new ValidationError("A published project cannot be withdrawn", { status: "published" });
      }
      await enqueueGalleryItemUploadsRetirement(client, itemId, [
        item.submitted_url,
        item.thumbnail_url,
        item.motion_url,
      ]);
      await client.query(`DELETE FROM gallery_items WHERE id = $1 AND submitted_by = $2`, [itemId, ctx.userId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return jsonResponse({ message: "Submission withdrawn" });
  }

  return {
    handleListMySubmissions,
    handleGetMySubmission,
    handleUpdateMySubmission,
    handleWithdrawMySubmission,
  };
}
