/**
 * Video Studio timestamped comments (Bonus 10) — CRUD nested under
 * `/video-projects/:id/comments`, team-scoped via `withVideoProjectAccess`
 * (same guard as video-studio.ts). Kept in its own factory so video-studio.ts
 * does not grow past its already-large footprint (AGENTS.md § Large-file rule).
 *
 * Mutations publish to the project SSE channel (`project:{id}:events`) so
 * other team members see comment changes live — the frontend routes these
 * through `dispatchVideoEvent` (AGENTS.md § Conditional gotchas).
 */

import {
  createVideoProjectAccessMiddleware,
  type VideoProjectAccessContext,
  videoProjectIdFromPath,
} from "@/api/middleware/video-project-access.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { ForbiddenError, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";
import { resolveRevisionModel } from "@/video-studio/job-actions.ts";

const COMMENT_COLUMNS =
  "id, video_project_id, video_asset_id, frame_x, frame_y, timecode_seconds, text, status, author_id, author_name, author_detached_reason, created_at, resolved_at, updated_at";

const VALID_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "resolved"]);

interface CommentRow {
  id: string;
  video_project_id: string;
  video_asset_id: string;
  frame_x: string | number;
  frame_y: string | number;
  timecode_seconds: string | number;
  text: string;
  status: string;
  author_id: string | null;
  author_name: string | null;
  author_detached_reason: "account_deleted" | null;
  created_at: string | Date;
  resolved_at: string | Date | null;
  updated_at: string | Date;
}

/** Coerce the NUMERIC columns (pg returns them as strings) to numbers. */
function toCommentResponse(row: CommentRow): Record<string, unknown> {
  return {
    ...row,
    frame_x: Number(row.frame_x),
    frame_y: Number(row.frame_y),
    timecode_seconds: Number(row.timecode_seconds),
  };
}

/** JSONB columns come back as objects from pg, but stay defensive (§4 #12). */
function parseJsonbRecord(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  const v = typeof raw === "string" ? JSON.parse(raw) : raw;
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/** Find the clip covering `timecode` in a final_export's clip_times table (D-11.2). */
function clipAtTimecode(metadata: Record<string, unknown>, timecode: number): string | null {
  const raw = metadata.clip_times;
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.clip_asset_id !== "string") continue;
    if (timecode >= Number(e.start_sec) && timecode < Number(e.end_sec)) return e.clip_asset_id;
  }
  return null;
}

const COMMENT_TEXT_MAX_CHARS = 2000;

/** A comment's text, or a revision prompt (`field`), trimmed and bounded the same way. */
function validateCommentText(raw: unknown, field: "text" | "prompt" = "text"): string {
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string`);
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError(`${field} must be non-empty`);
  if (trimmed.length > COMMENT_TEXT_MAX_CHARS) {
    throw new ValidationError(`${field} must be ≤${COMMENT_TEXT_MAX_CHARS} characters`);
  }
  return trimmed;
}

function validateStatus(raw: unknown): string {
  if (typeof raw !== "string" || !VALID_STATUSES.has(raw)) {
    throw new ValidationError(`status must be one of: ${[...VALID_STATUSES].join(", ")}`);
  }
  return raw;
}

function validateTimecode(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new ValidationError("timecode_seconds must be a number ≥ 0");
  }
  return raw;
}

function validateFrameCoord(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new ValidationError(`${field} must be a number in [0, 1]`);
  }
  return raw;
}

export function createVideoCommentRoutes(pool: PgPool, eventBus?: ProjectEventBus) {
  const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool);
  const idPattern = /^\/video-projects\/([a-f0-9-]{36})(?:\/|$)/;
  const commentIdPattern = /\/comments\/([a-f0-9-]{36})(?:\/revise)?$/;

  function commentIdFromPath(req: Request): string {
    const m = new URL(req.url).pathname.match(commentIdPattern);
    if (!m?.[1]) throw new NotFoundError("video_comment", "");
    return m[1];
  }

  /** POST /video-projects/:id/comments — anchor a comment to an asset timecode. */
  async function createComment(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    const assetId = body.video_asset_id;
    if (typeof assetId !== "string") throw new ValidationError("video_asset_id is required");
    const frameX = validateFrameCoord(body.frame_x, "frame_x");
    const frameY = validateFrameCoord(body.frame_y, "frame_y");
    const timecode = validateTimecode(body.timecode_seconds);
    const text = validateCommentText(body.text);

    const assetRes = await pool.query<{ duration_seconds: string | number | null }>(
      `SELECT duration_seconds FROM video_assets WHERE id = $1 AND video_project_id = $2`,
      [assetId, ctx.videoProjectId],
    );
    const asset = assetRes.rows[0];
    if (!asset) throw new NotFoundError("video_asset", assetId);
    const duration = asset.duration_seconds == null ? null : Number(asset.duration_seconds);
    if (duration != null && timecode > duration) {
      throw new ValidationError(`timecode_seconds must be ≤ the asset duration (${duration}s)`);
    }

    const inserted = await pool.query<CommentRow>(
      `WITH eligible AS MATERIALIZED (
         SELECT id, COALESCE(name, $8) AS name FROM users WHERE id = $7 AND disabled = FALSE FOR SHARE
       )
       INSERT INTO video_comments
         (video_project_id, video_asset_id, frame_x, frame_y, timecode_seconds, text, author_id, author_name)
       SELECT $1, $2, $3, $4, $5, $6, eligible.id, eligible.name
         FROM eligible
       RETURNING ${COMMENT_COLUMNS}`,
      [ctx.videoProjectId, assetId, frameX, frameY, timecode, text, ctx.userId, ctx.name || null],
    );
    const row = inserted.rows[0];
    if (!row) throw new ForbiddenError("Account deletion is in progress");
    const comment = toCommentResponse(row);
    await eventBus?.publish(ctx.videoProjectId, { type: "video_comment_created", payload: { comment } });
    return jsonResponse({ comment }, 201);
  }

  async function requireCommentAuthorOrAdmin(
    commentId: string,
    ctx: VideoProjectAccessContext,
    refusal: string,
  ): Promise<{ video_asset_id: string }> {
    const existing = await pool.query<{ author_id: string | null; video_asset_id: string }>(
      `SELECT author_id, video_asset_id FROM video_comments WHERE id = $1 AND video_project_id = $2`,
      [commentId, ctx.videoProjectId],
    );
    const row = existing.rows[0];
    if (!row) throw new NotFoundError("video_comment", commentId);
    if (row.author_id !== ctx.userId && ctx.userRole !== "admin") throw new ForbiddenError(refusal);
    return row;
  }

  /**
   * PATCH /video-projects/:id/comments/:commentId — edit text and/or status.
   * The text appears under the author's name, so only the author or an admin
   * rewrites it; any project member may move the status.
   */
  async function updateComment(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const commentId = commentIdFromPath(req);
    const body = await readJsonBody(req);

    const sets: string[] = [];
    const params: unknown[] = [];
    let resolvedTransition = false;
    if (body.text !== undefined) {
      params.push(validateCommentText(body.text));
      sets.push(`text = $${params.length}`);
      await requireCommentAuthorOrAdmin(commentId, ctx, "only the comment author or an admin can edit this comment");
    }
    if (body.status !== undefined) {
      const status = validateStatus(body.status);
      params.push(status);
      sets.push(`status = $${params.length}`);
      if (status === "resolved") {
        sets.push(`resolved_at = NOW()`);
        resolvedTransition = true;
      } else {
        sets.push(`resolved_at = NULL`);
      }
    }
    if (sets.length === 0) throw new ValidationError("at least one of text, status is required");

    params.push(commentId);
    params.push(ctx.videoProjectId);
    const updated = await pool.query<CommentRow>(
      `UPDATE video_comments SET ${sets.join(", ")}
        WHERE id = $${params.length - 1} AND video_project_id = $${params.length}
        RETURNING ${COMMENT_COLUMNS}`,
      params,
    );
    const row = updated.rows[0];
    if (!row) throw new NotFoundError("video_comment", commentId);
    const comment = toCommentResponse(row);
    await eventBus?.publish(ctx.videoProjectId, {
      type: resolvedTransition ? "video_comment_resolved" : "video_comment_updated",
      payload: { comment },
    });
    return jsonResponse({ comment });
  }

  /** DELETE /video-projects/:id/comments/:commentId — author or admin only. */
  async function deleteComment(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const commentId = commentIdFromPath(req);
    const row = await requireCommentAuthorOrAdmin(
      commentId,
      ctx,
      "only the comment author or an admin can delete this comment",
    );

    await pool.query(`DELETE FROM video_comments WHERE id = $1 AND video_project_id = $2`, [
      commentId,
      ctx.videoProjectId,
    ]);
    await eventBus?.publish(ctx.videoProjectId, {
      type: "video_comment_deleted",
      payload: { comment_id: commentId, video_asset_id: row.video_asset_id },
    });
    return jsonResponse({ comment_id: commentId, deleted: true });
  }

  /**
   * POST /video-projects/:id/comments/:commentId/revise — re-run the
   * video_generation node that produced the commented clip, with a revision
   * note appended (Bonus 11): the optional JSON `prompt`, else the comment text. The prior clip is preserved; the new
   * clip is NOT auto-swapped — the user accepts it via /clip-sequence/:nodeId/swap.
   */
  async function reviseScene(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const commentId = commentIdFromPath(req);
    // The person revising may word the note differently from the comment, which
    // may not be theirs to rewrite; their wording travels with the job instead.
    const body = req.body ? await readJsonBody(req) : {};
    const revisionNote = body.prompt === undefined ? null : validateCommentText(body.prompt, "prompt");
    const c = await pool.query<{ video_asset_id: string; timecode_seconds: string | number; text: string }>(
      `SELECT video_asset_id, timecode_seconds, text FROM video_comments WHERE id = $1 AND video_project_id = $2`,
      [commentId, ctx.videoProjectId],
    );
    const comment = c.rows[0];
    if (!comment) throw new NotFoundError("video_comment", commentId);

    const assetRes = await pool.query<{ kind: string; node_id: string | null; metadata: unknown }>(
      `SELECT kind, node_id, metadata FROM video_assets WHERE id = $1 AND video_project_id = $2`,
      [comment.video_asset_id, ctx.videoProjectId],
    );
    const asset = assetRes.rows[0];
    if (!asset) throw new NotFoundError("video_asset", comment.video_asset_id);

    let targetNodeId: string | null = null;
    if (asset.kind === "generated_clip") {
      targetNodeId = asset.node_id;
    } else if (asset.kind === "final_export") {
      const clipAssetId = clipAtTimecode(parseJsonbRecord(asset.metadata), Number(comment.timecode_seconds));
      if (clipAssetId) {
        const clipRes = await pool.query<{ node_id: string | null }>(
          `SELECT node_id FROM video_assets WHERE id = $1 AND video_project_id = $2`,
          [clipAssetId, ctx.videoProjectId],
        );
        targetNodeId = clipRes.rows[0]?.node_id ?? null;
      }
    }
    if (!targetNodeId) {
      throw new WorkerError("this comment is not anchored to a revisable clip", "NO_REVISABLE_CLIP", 400);
    }

    const proj = await pool.query<{ status: string; excluded_video_models: string[] | null }>(
      `SELECT status, excluded_video_models FROM video_projects WHERE id = $1`,
      [ctx.videoProjectId],
    );
    if (proj.rows[0]?.status === "exporting") {
      throw new WorkerError("can't revise a scene while an export is in progress", "PROJECT_EXPORTING", 409);
    }

    const last = await pool.query<{ input: unknown; model: string | null }>(
      `SELECT input, model FROM video_generation_jobs
        WHERE node_id = $1 AND video_project_id = $2 AND job_type = 'video'
        ORDER BY created_at DESC LIMIT 1`,
      [targetNodeId, ctx.videoProjectId],
    );
    const prior = last.rows[0];
    if (!prior) {
      throw new WorkerError("the upstream node has no prior generation to revise", "NO_REVISABLE_CLIP", 400);
    }
    const input = parseJsonbRecord(prior.input);
    const basePrompt = typeof input.prompt === "string" ? input.prompt : "";
    input.prompt = `${basePrompt}\n\nRevision note: ${revisionNote ?? comment.text}`.trim();
    const revisionModel = resolveRevisionModel(prior.model, proj.rows[0]?.excluded_video_models ?? []);

    try {
      const inserted = await pool.query<{ id: string }>(
        `INSERT INTO video_generation_jobs
           (video_project_id, node_id, job_type, status, model, input, source_video_comment_id)
         VALUES ($1, $2, 'video', 'queued', $3, $4::jsonb, $5)
         RETURNING id`,
        [ctx.videoProjectId, targetNodeId, revisionModel, JSON.stringify(input), commentId],
      );
      const jobId = inserted.rows[0]?.id;
      if (!jobId) throw new NotFoundError("video_generation_job", "create_failed");
      return jsonResponse({ job_id: jobId, node_id: targetNodeId, status: "queued" }, 201);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
        throw new WorkerError("a generation job is already in flight for this node", "JOB_ALREADY_IN_FLIGHT", 409);
      }
      throw err;
    }
  }

  return {
    createComment: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(createComment),
    updateComment: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(updateComment),
    deleteComment: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(deleteComment),
    reviseScene: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(reviseScene),
  };
}
