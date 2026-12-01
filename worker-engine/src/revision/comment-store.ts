/**
 * Comment Store — database operations for element comments.
 */

import type { PgPool } from "@/db/pool.ts";
import type { CommentScope, CommentStatus, CommentViewport, ElementComment } from "@/shared/index.ts";
import { DatabaseError, NotFoundError, normalizePageSlug } from "@/shared/index.ts";

interface CreateCommentInput {
  run_id: string;
  step_id: string;
  artifact_version?: number;
  node_id?: string | null;
  x?: number | null;
  y?: number | null;
  text: string;
  author?: string | null;
  viewport?: CommentViewport;
  target_artifact_run_id?: string | null;
  target_artifact_phase?: string | null;
  /** Multi-page: defaults to "index" for single-page sites. */
  page_slug?: string;
  /** "page" (default) or "shared" for nav/footer edits that affect all pages. */
  scope?: CommentScope;
}

interface UpdateCommentInput {
  status?: CommentStatus;
  text?: string;
}

/**
 * Create a new element comment.
 */
export async function createComment(pool: PgPool, input: CreateCommentInput): Promise<ElementComment> {
  const result = await pool.query<ElementComment>(
    `INSERT INTO element_comments (
       run_id, step_id, artifact_version, node_id, x, y, text, author, viewport,
       target_artifact_run_id, target_artifact_phase, page_slug, scope
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING *`,
    [
      input.run_id,
      input.step_id,
      input.artifact_version ?? 1,
      input.node_id ?? null,
      input.x ?? null,
      input.y ?? null,
      input.text,
      input.author ?? null,
      input.viewport ?? "desktop",
      input.target_artifact_run_id ?? null,
      input.target_artifact_phase ?? null,
      normalizePageSlug(input.page_slug ?? "index"),
      input.scope ?? "page",
    ],
  );

  const row = result.rows[0];
  if (!row) {
    throw new DatabaseError("INSERT did not return a row");
  }
  return row;
}

/**
 * List all comments for a given run.
 */
export async function listCommentsByRun(pool: PgPool, runId: string): Promise<ElementComment[]> {
  const result = await pool.query<ElementComment>(
    `SELECT * FROM element_comments WHERE run_id = $1 ORDER BY created_at ASC`,
    [runId],
  );
  return result.rows;
}

/**
 * Get a single comment by ID.
 */
export async function getComment(pool: PgPool, commentId: string): Promise<ElementComment> {
  const result = await pool.query<ElementComment>(`SELECT * FROM element_comments WHERE id = $1`, [commentId]);
  const row = result.rows[0];
  if (!row) {
    throw new NotFoundError("Comment", commentId);
  }
  return row;
}

/**
 * Update a comment (status and/or text).
 * Sets resolved_at when status changes to 'resolved'.
 */
export async function updateComment(
  pool: PgPool,
  commentId: string,
  input: UpdateCommentInput,
): Promise<ElementComment> {
  // Build SET clauses dynamically
  const sets: string[] = [];
  const values: unknown[] = [];
  let paramIdx = 1;

  if (input.status !== undefined) {
    sets.push(`status = $${paramIdx++}`);
    values.push(input.status);

    if (input.status === "resolved") {
      sets.push(`resolved_at = now()`);
    }
  }

  if (input.text !== undefined) {
    sets.push(`text = $${paramIdx++}`);
    values.push(input.text);
  }

  if (sets.length === 0) {
    return getComment(pool, commentId);
  }

  values.push(commentId);
  const result = await pool.query<ElementComment>(
    `UPDATE element_comments SET ${sets.join(", ")} WHERE id = $${paramIdx} RETURNING *`,
    values,
  );

  const row = result.rows[0];
  if (!row) {
    throw new NotFoundError("Comment", commentId);
  }
  return row;
}

/**
 * Delete a comment by ID.
 * Also deletes associated comment_tasks.
 */
export async function deleteComment(pool: PgPool, commentId: string): Promise<void> {
  // Delete child records first (comment_tasks)
  await pool.query(`DELETE FROM comment_tasks WHERE comment_id = $1`, [commentId]);

  const result = await pool.query(`DELETE FROM element_comments WHERE id = $1`, [commentId]);

  if (result.rowCount === 0) {
    throw new NotFoundError("Comment", commentId);
  }
}
