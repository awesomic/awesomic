/**
 * Idempotency middleware.
 * Checks `Idempotency-Key` header against `runs` table in PostgreSQL.
 * If a run with that key already exists, returns the existing run_id.
 */

import type { PgPool } from "@/db/pool.ts";
import type { Run } from "@/shared/index.ts";
import { IdempotencyConflictError, ValidationError } from "@/shared/index.ts";

export interface IdempotencyCheck {
  /** The idempotency key from the header. */
  key: string;
  /** The existing run if found, or null if this is a new key. */
  existingRun: Run | null;
}

/**
 * Extract and validate the Idempotency-Key header.
 * Throws ValidationError if header is missing.
 */
export function extractIdempotencyKey(req: Request): string {
  const key = req.headers.get("Idempotency-Key");
  if (!key || key.trim() === "") {
    throw new ValidationError("Idempotency-Key header is required", {
      "Idempotency-Key": "missing or empty",
    });
  }
  return key.trim();
}

/**
 * Read the `Idempotency-Key` header when present, else return null. Unlike
 * extractIdempotencyKey this never throws — for endpoints where the key is an
 * optional retry-dedup hint rather than a hard requirement.
 */
export function optionalIdempotencyKey(req: Request): string | null {
  const key = req.headers.get("Idempotency-Key");
  return key && key.trim() !== "" ? key.trim() : null;
}

/**
 * Check if a run with the given idempotency key already exists.
 * Returns the existing run or null.
 */
export async function checkIdempotency(pool: PgPool, idempotencyKey: string): Promise<Run | null> {
  const result = await pool.query<{
    id: string;
    task_id: string;
    status: string;
    current_step_id: string | null;
    idempotency_key: string;
    session_id: string;
    role: string;
    started_at: Date;
    ended_at: Date | null;
    error: string | null;
    parent_run_id: string | null;
    revision_feedback: string | null;
  }>(
    `SELECT id, task_id, status, current_step_id, idempotency_key,
            session_id, role, started_at, ended_at, error,
            parent_run_id, revision_feedback
     FROM runs
     WHERE idempotency_key = $1`,
    [idempotencyKey],
  );

  const row = result.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    task_id: row.task_id,
    status: row.status as Run["status"],
    current_step_id: row.current_step_id,
    idempotency_key: row.idempotency_key,
    session_id: row.session_id,
    role: row.role as Run["role"],
    started_at: row.started_at,
    ended_at: row.ended_at,
    error: row.error,
    parent_run_id: row.parent_run_id,
    revision_feedback: row.revision_feedback,
  };
}

/**
 * Full idempotency check: extract key + lookup in DB.
 * Returns the key and any existing run.
 */
export async function validateIdempotency(req: Request, pool: PgPool): Promise<IdempotencyCheck> {
  const key = extractIdempotencyKey(req);
  const existingRun = await checkIdempotency(pool, key);
  return { key, existingRun };
}

/**
 * If the run already exists, throw an IdempotencyConflictError.
 * The error handler will catch this and return the appropriate response.
 * This is used when you want strict idempotency behavior.
 */
export function assertNewRun(check: IdempotencyCheck): void {
  if (check.existingRun) {
    throw new IdempotencyConflictError(check.key, check.existingRun.id);
  }
}
