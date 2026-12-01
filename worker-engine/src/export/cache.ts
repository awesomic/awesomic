/**
 * Export cache — DB-backed lookup + lifecycle row updates.
 *
 * Cache key: (run_id, format, artifact_hash). The DB has a UNIQUE constraint
 * on the triple (migration 061), so the second concurrent caller's INSERT
 * will collide — we surface that to the route as a coalesce signal.
 */

import type { PgPool } from "@/db/pool.ts";
import type { ExportFormat, ExportRenderResult } from "./types.ts";

export type ExportStatus = "queued" | "rendering" | "done" | "failed";

export interface ExportRow {
  id: string;
  run_id: string;
  format: ExportFormat;
  artifact_hash: string;
  status: ExportStatus;
  size_bytes: number | null;
  file_path: string | null;
  download_url: string | null;
  expires_at: Date | null;
  error: string | null;
  idempotency_key: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

interface ExportRowDb extends Omit<ExportRow, "metadata" | "size_bytes"> {
  metadata: unknown;
  /** PG BIGINT: driver returns string to preserve precision past 2^53. */
  size_bytes: string | number | null;
}

function decodeMetadata(raw: unknown): Record<string, unknown> {
  // Bun.sql / pg return JSONB as objects, but a string slips through if the
  // column is read via a driver path that bypasses the JSON deserializer
  // (AGENTS.md § Conditional gotchas). Guard once here so callers consume a plain object.
  if (raw == null) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (typeof raw === "object") return raw as Record<string, unknown>;
  return {};
}

/**
 * Normalize a PG BIGINT to a JS number.
 *
 * Bun.sql / pg return BIGINT as string to avoid precision loss past 2^53.
 * Files >9 PB don't exist, so casting to number is safe for `size_bytes`.
 * Mirrors the established codebase pattern (manifest.ts:194,
 * step-supervisor.ts:2075).
 */
export function decodeBigint(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string") {
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function rowFromDb(row: ExportRowDb): ExportRow {
  return {
    ...row,
    metadata: decodeMetadata(row.metadata),
    size_bytes: decodeBigint(row.size_bytes),
  };
}

const SELECT_COLS = `id, run_id, format, artifact_hash, status, size_bytes, file_path,
  download_url, expires_at, error, idempotency_key, metadata, created_at, updated_at`;

/** Look up a cached export by content key. Returns the row regardless of status. */
export async function findCachedExport(
  pool: PgPool,
  runId: string,
  format: ExportFormat,
  artifactHash: string,
): Promise<ExportRow | null> {
  const result = await pool.query<ExportRowDb>(
    `SELECT ${SELECT_COLS} FROM exports
       WHERE run_id = $1 AND format = $2 AND artifact_hash = $3`,
    [runId, format, artifactHash],
  );
  const row = result.rows[0];
  return row ? rowFromDb(row) : null;
}

/**
 * Insert a queued export row. Throws PG 23505 (unique_violation) iff a row
 * already exists for (run_id, format, artifact_hash) — caller should treat
 * that as a coalesce signal and look up the existing row.
 */
export async function insertQueuedExport(
  pool: PgPool,
  runId: string,
  format: ExportFormat,
  artifactHash: string,
  idempotencyKey: string | null,
): Promise<ExportRow> {
  const result = await pool.query<ExportRowDb>(
    `INSERT INTO exports (run_id, format, artifact_hash, status, idempotency_key)
     VALUES ($1, $2, $3, 'queued', $4)
     RETURNING ${SELECT_COLS}`,
    [runId, format, artifactHash, idempotencyKey],
  );
  const row = result.rows[0];
  if (!row) throw new Error("INSERT exports row returned no rows");
  return rowFromDb(row);
}

export async function markExportRendering(pool: PgPool, exportId: string): Promise<void> {
  await pool.query(`UPDATE exports SET status = 'rendering' WHERE id = $1`, [exportId]);
}

export async function markExportDone(
  pool: PgPool,
  exportId: string,
  result: ExportRenderResult,
  downloadUrl: string,
  expiresAt: Date | null,
): Promise<ExportRow> {
  // Persist the renderer's intended download filename inside metadata so the
  // GET /export/.../file route can return a Content-Disposition that matches
  // (e.g. `<project>-handoff.zip`, not just `<project>.zip`).
  const metadata = {
    ...(result.metadata ?? {}),
    download_filename: result.filename,
  };
  const updated = await pool.query<ExportRowDb>(
    `UPDATE exports
        SET status = 'done',
            size_bytes = $2,
            file_path = $3,
            download_url = $4,
            expires_at = $5,
            metadata = $6,
            error = NULL
      WHERE id = $1
      RETURNING ${SELECT_COLS}`,
    [exportId, result.sizeBytes, result.filePath, downloadUrl, expiresAt, JSON.stringify(metadata)],
  );
  const row = updated.rows[0];
  if (!row) throw new Error(`exports row ${exportId} disappeared during markExportDone`);
  return rowFromDb(row);
}

export async function markExportFailed(pool: PgPool, exportId: string, error: string): Promise<void> {
  await pool.query(`UPDATE exports SET status = 'failed', error = $2 WHERE id = $1`, [exportId, error]);
}
