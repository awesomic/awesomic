import { legacyTaskKindSql } from "@/projects/chat-access.ts";
/**
 * Submit a generation link to Trends as a pending item. One path for the
 * "Submit a project" form (`POST /trends/submit`) and the agent's Trends tool,
 * so both get the same owner gate, preflight, frozen copy, and thumbnail.
 *
 * A share-link submission never needs the page to be public: only the chat's
 * owner may submit it, and the frozen copy is read as that owner — the page
 * and exactly the styles, media and scripts it loads, nothing else.
 */

import { listGalleryCategories, readGalleryCategory } from "@/api/lib/gallery-categories.ts";
import { parseAgentPreviewUrl } from "@/api/lib/gallery-preview-source.ts";
import { extractShowcaseIdFromUrl, resolveViewableRunId } from "@/api/lib/gallery-run-authority.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { normalizeGalleryTags, validateGalleryMetadata } from "@/gallery-catalog/metadata.ts";
import { type GalleryPreflightRejection, runGalleryPreflight } from "@/gallery-publish/preflight.ts";
import { createSessionGalleryPreflightSource } from "@/gallery-publish/session-source.ts";
import { freezeAndRecordGalleryPublish } from "@/gallery-publish/submit.ts";
import { createLogger, ForbiddenError, GalleryFreezeRejectedError, ValidationError } from "@/shared/index.ts";
import type { createAgentCwdHandler } from "./agent-cwd.ts";
import { parseTrendModelsField } from "./gallery-submissions.ts";
import { scheduleScreenshot } from "./gallery-thumbnail.ts";
import { parseGalleryUploadUrl } from "./gallery-upload.ts";

type AgentCwd = ReturnType<typeof createAgentCwdHandler>;

const log = createLogger("gallery");

export interface TrendsLinkSubmitDeps {
  pool: PgPool;
  agentCwd: AgentCwd | null;
  galleryPublishRoot: string;
}

/** The submission as received; `url` and `title` already trimmed, the rest validated here. */
export interface TrendsLinkSubmission {
  url: string;
  title: string;
  category: unknown;
  tags: unknown;
  metadata: unknown;
  models: unknown;
}

/**
 * Turn preflight rejections into ValidationError-shaped fields so a bad
 * submission gets a specific, actionable reason instead of a bare 400 — the
 * plan's "specific authoring error", not "URL rejected".
 */
function galleryPreflightRejectionFields(rejections: readonly GalleryPreflightRejection[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const r of rejections) {
    const detail = r.scheme ? `${r.code}: unsupported scheme "${r.scheme}"` : r.code;
    fields[r.ref] = fields[r.ref] ? `${fields[r.ref]}; ${detail}` : detail;
  }
  return fields;
}

/** Insert the pending item, freeze a share link, and schedule its thumbnail. Returns the inserted row. */
export async function submitTrendsLink(
  deps: TrendsLinkSubmitDeps,
  ctx: AuthContext,
  input: TrendsLinkSubmission,
): Promise<Record<string, unknown> & { id: string }> {
  const { pool, agentCwd, galleryPublishRoot } = deps;
  let url = input.url;
  const title = input.title;

  if (!url) {
    throw new ValidationError("URL is required", { url: "required" });
  }
  if (!title) {
    throw new ValidationError("Title is required", { title: "required" });
  }
  if (parseGalleryUploadUrl(url)) {
    throw new ValidationError("Uploaded media must use the upload flow", { url: "unsupported" });
  }

  // A showcase URL resubmits the caller's own trend from its recorded source;
  // someone else's trend is refused, never silently copied.
  const showcaseId = extractShowcaseIdFromUrl(url);
  if (showcaseId) {
    const gi = await pool.query<{ submitted_url: string | null }>(
      `SELECT submitted_url FROM gallery_items WHERE id = $1 AND submitted_by = $2`,
      [showcaseId, ctx.userId],
    );
    const ownSource = gi.rows[0]?.submitted_url;
    if (!ownSource) {
      throw new ValidationError("You can only resubmit your own trend", { url: "not_owner" });
    }
    url = ownSource;
  }

  // A v2 share link is submitted by the chat's owner only. The page stays as
  // private as they keep it: the copy below is read as them, not anonymously.
  const share = parseAgentPreviewUrl(url);
  if (share) {
    if (!agentCwd) throw new ValidationError("Project links cannot be submitted right now", { url: "unavailable" });
    // Validates the session id and the caller's share rights before anything reads by it.
    await agentCwd.assertFileShareManager(share.sessionId, ctx);
    const session = await pool.query<{ created_by: string }>(
      `SELECT t.created_by
         FROM agent_sessions s
         JOIN (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t ON t.id = s.task_id
        WHERE s.id = $1`,
      [share.sessionId],
    );
    if (session.rows[0]?.created_by !== ctx.userId) {
      throw new ForbiddenError("Only the chat owner can submit this page");
    }
  }

  // A share-link submission gets frozen: reject it up front (before creating
  // any row) if it can never pass — file://, external refs, missing deps —
  // rather than creating a pending item that can never pass review.
  if (share && agentCwd) {
    const source = createSessionGalleryPreflightSource(agentCwd, share.sessionId, { ctx, entryPath: share.file });
    const preflight = await runGalleryPreflight(source, share.file);
    if (!preflight.ok) {
      throw new GalleryFreezeRejectedError(
        galleryPreflightRejectionFields(preflight.rejections),
        preflight.rejections.map((r) => ({
          code: r.code,
          ref: r.ref,
          referenced_from: r.referencedFrom,
          ...(r.scheme ? { scheme: r.scheme } : {}),
        })),
      );
    }
  }

  const category = readGalleryCategory(input.category, await listGalleryCategories(pool));
  const tags = normalizeGalleryTags(input.tags);
  const metadata = validateGalleryMetadata(input.metadata);
  const models = parseTrendModelsField(input.models);

  // Pin the run current at submission time — only one this caller may view,
  // so the public thumbnail and frozen copy never show another user's run.
  const runId = await resolveViewableRunId(pool, ctx, url);

  const result = await pool.query(
    `INSERT INTO gallery_items (title, category, submitted_url, submitted_by, status, run_id, tags, metadata, models)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6::jsonb, $7::jsonb, $8::jsonb)
     RETURNING id, title, category, submitted_url, status, created_at, run_id, tags, metadata, models`,
    [title, category, url, ctx.userId, runId, ...[tags, metadata, models].map((v) => (v ? JSON.stringify(v) : null))],
  );

  const item = result.rows[0] as Record<string, unknown> & { id: string };

  // Freeze the accepted candidate into a Gallery-owned copy. The reviewer
  // approves the frozen copy, not the mutable source — approval only flips
  // the active pointer (handleReviewItem), never re-reads submitted_url.
  if (share && agentCwd) {
    await freezeAndRecordGalleryPublish({
      pool,
      source: createSessionGalleryPreflightSource(agentCwd, share.sessionId, { ctx, entryPath: share.file }),
      publishRoot: galleryPublishRoot,
      galleryItemId: item.id,
      entryPath: share.file,
      provenance: "submission",
      sourceUrl: url,
      createdBy: ctx.userId,
      actor: { kind: "runner", principal: ctx.userId },
    }).catch((err: unknown) => {
      // The submission itself already succeeded (the row exists); a freeze
      // crash here (vs. a normal preflight/materialize rejection, which
      // freezeAndRecordGalleryPublish records as a 'failed' row, not a
      // throw) is unexpected infra trouble, not an authoring error — log
      // and leave the item pending with no ready publish rather than fail
      // the whole request after the row is already committed.
      log.error("gallery freeze crashed after submission accepted", { err, itemId: item.id });
    });
  }

  // Screenshot the frozen copy now so the submission shows a preview while it
  // awaits review. Previously a thumbnail was only scheduled on approval, so
  // every pending submission rendered "No preview" in the queue.
  scheduleScreenshot(pool, item.id, url, runId);

  return item;
}
