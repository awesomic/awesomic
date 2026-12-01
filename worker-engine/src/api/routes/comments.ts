/**
 * CRUD endpoints for element comments.
 *
 * POST   /runs/:run_id/comments — create comment
 * GET    /runs/:run_id/comments — list comments for a run
 * PATCH  /comments/:comment_id  — update comment (status/text)
 * DELETE /comments/:comment_id  — delete comment
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireCommentOwnerOrAdmin, requireRunAccess } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { createComment, deleteComment, listCommentsByRun, updateComment } from "@/revision/index.ts";
import type { CommentScope, CommentStatus, CommentViewport } from "@/shared/index.ts";
import { isValidUUID, NotFoundError, normalizePageSlug, ValidationError } from "@/shared/index.ts";

const VALID_COMMENT_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "resolved"]);

const VALID_VIEWPORTS: ReadonlySet<string> = new Set(["desktop", "tablet", "mobile"]);

const VALID_SCOPES: ReadonlySet<string> = new Set(["page", "shared"]);

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

interface CreateCommentBody {
  step_id: string;
  text: string;
  artifact_version?: number;
  node_id?: string | null;
  x?: number | null;
  y?: number | null;
  author?: string | null;
  viewport?: CommentViewport;
  target_artifact_run_id?: string | null;
  target_artifact_phase?: string | null;
  page_slug?: string;
  scope?: CommentScope;
}

function validateCreateBody(body: unknown): CreateCommentBody {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }
  const obj = body as Record<string, unknown>;

  if (typeof obj.step_id !== "string" || obj.step_id === "") {
    throw new ValidationError("step_id is required", {
      step_id: "must be a non-empty string",
    });
  }

  if (typeof obj.text !== "string" || obj.text.trim() === "") {
    throw new ValidationError("text is required", {
      text: "must be a non-empty string",
    });
  }

  if (obj.artifact_version !== undefined && typeof obj.artifact_version !== "number") {
    throw new ValidationError("artifact_version must be a number", {
      artifact_version: `got "${typeof obj.artifact_version}"`,
    });
  }

  if (obj.x !== undefined && obj.x !== null && typeof obj.x !== "number") {
    throw new ValidationError("x must be a number or null", {
      x: `got "${typeof obj.x}"`,
    });
  }

  if (obj.y !== undefined && obj.y !== null && typeof obj.y !== "number") {
    throw new ValidationError("y must be a number or null", {
      y: `got "${typeof obj.y}"`,
    });
  }

  if (obj.viewport !== undefined && (typeof obj.viewport !== "string" || !VALID_VIEWPORTS.has(obj.viewport))) {
    throw new ValidationError(`viewport must be one of: ${[...VALID_VIEWPORTS].join(", ")}`, {
      viewport: `got "${String(obj.viewport)}"`,
    });
  }

  if (obj.target_artifact_run_id !== undefined && obj.target_artifact_run_id !== null) {
    if (typeof obj.target_artifact_run_id !== "string" || !isValidUUID(obj.target_artifact_run_id)) {
      throw new ValidationError("target_artifact_run_id must be a valid UUID", {
        target_artifact_run_id: `got "${String(obj.target_artifact_run_id)}"`,
      });
    }
  }

  if (obj.target_artifact_phase !== undefined && obj.target_artifact_phase !== null) {
    if (typeof obj.target_artifact_phase !== "string" || obj.target_artifact_phase === "") {
      throw new ValidationError("target_artifact_phase must be a non-empty string", {
        target_artifact_phase: `got "${String(obj.target_artifact_phase)}"`,
      });
    }
  }

  if (obj.scope !== undefined && (typeof obj.scope !== "string" || !VALID_SCOPES.has(obj.scope))) {
    throw new ValidationError(`scope must be one of: ${[...VALID_SCOPES].join(", ")}`, {
      scope: `got "${String(obj.scope)}"`,
    });
  }

  return {
    step_id: obj.step_id as string,
    text: (obj.text as string).trim(),
    artifact_version: obj.artifact_version as number | undefined,
    node_id: (obj.node_id as string | null | undefined) ?? null,
    x: (obj.x as number | null | undefined) ?? null,
    y: (obj.y as number | null | undefined) ?? null,
    author: (obj.author as string | null | undefined) ?? null,
    viewport: (obj.viewport as CommentViewport | undefined) ?? undefined,
    target_artifact_run_id: (obj.target_artifact_run_id as string | null | undefined) ?? null,
    target_artifact_phase: (obj.target_artifact_phase as string | null | undefined) ?? null,
    page_slug: typeof obj.page_slug === "string" ? normalizePageSlug(obj.page_slug) : undefined,
    scope: (obj.scope as CommentScope | undefined) ?? undefined,
  };
}

interface UpdateCommentBody {
  status?: CommentStatus;
  text?: string;
}

function validateUpdateBody(body: unknown): UpdateCommentBody {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }
  const obj = body as Record<string, unknown>;

  const result: UpdateCommentBody = {};

  if (obj.status !== undefined) {
    if (typeof obj.status !== "string" || !VALID_COMMENT_STATUSES.has(obj.status)) {
      throw new ValidationError(`status must be one of: ${[...VALID_COMMENT_STATUSES].join(", ")}`, {
        status: `got "${String(obj.status)}"`,
      });
    }
    result.status = obj.status as CommentStatus;
  }

  if (obj.text !== undefined) {
    if (typeof obj.text !== "string" || obj.text.trim() === "") {
      throw new ValidationError("text must be a non-empty string", {
        text: "must be a non-empty string",
      });
    }
    result.text = (obj.text as string).trim();
  }

  if (result.status === undefined && result.text === undefined) {
    throw new ValidationError("At least one of status or text must be provided");
  }

  return result;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

export function createCommentsHandlers(pool: PgPool) {
  /**
   * POST /runs/:run_id/comments
   */
  async function handleCreateComment(req: Request, runId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(runId)) {
      throw new ValidationError("run_id must be a valid UUID", {
        run_id: "must be a valid UUID",
      });
    }

    // Verify run exists
    const runCheck = await pool.query(`SELECT id FROM runs WHERE id = $1`, [runId]);
    if (runCheck.rows.length === 0) {
      throw new NotFoundError("Run", runId);
    }

    // Verify ownership
    await requireRunAccess(pool, runId, ctx, "view");

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }

    const body = validateCreateBody(rawBody);

    const comment = await createComment(pool, {
      run_id: runId,
      step_id: body.step_id,
      artifact_version: body.artifact_version,
      node_id: body.node_id,
      x: body.x,
      y: body.y,
      text: body.text,
      author: body.author,
      viewport: body.viewport,
      target_artifact_run_id: body.target_artifact_run_id,
      target_artifact_phase: body.target_artifact_phase,
      page_slug: body.page_slug,
      scope: body.scope,
    });

    return jsonResponse(comment, 201);
  }

  /**
   * GET /runs/:run_id/comments
   */
  async function handleListComments(_req: Request, runId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(runId)) {
      throw new ValidationError("run_id must be a valid UUID", {
        run_id: "must be a valid UUID",
      });
    }

    // Verify run exists
    const runCheck = await pool.query(`SELECT id FROM runs WHERE id = $1`, [runId]);
    if (runCheck.rows.length === 0) {
      throw new NotFoundError("Run", runId);
    }
    await requireRunAccess(pool, runId, ctx, "view");

    const comments = await listCommentsByRun(pool, runId);
    return jsonResponse(comments);
  }

  /**
   * PATCH /comments/:comment_id
   */
  async function handleUpdateComment(req: Request, commentId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(commentId)) {
      throw new ValidationError("comment_id must be a valid UUID", {
        comment_id: "must be a valid UUID",
      });
    }

    // Verify ownership
    await requireCommentOwnerOrAdmin(pool, commentId, ctx);

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }

    const body = validateUpdateBody(rawBody);
    const comment = await updateComment(pool, commentId, body);
    return jsonResponse(comment);
  }

  /**
   * DELETE /comments/:comment_id
   */
  async function handleDeleteComment(_req: Request, commentId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(commentId)) {
      throw new ValidationError("comment_id must be a valid UUID", {
        comment_id: "must be a valid UUID",
      });
    }

    // Verify ownership
    await requireCommentOwnerOrAdmin(pool, commentId, ctx);

    await deleteComment(pool, commentId);
    return jsonResponse({ deleted: true });
  }

  return {
    handleCreateComment,
    handleListComments,
    handleUpdateComment,
    handleDeleteComment,
  };
}
