import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError } from "@/shared/index.ts";

export interface VideoGraphRevisionMutation<T> {
  value: T;
  changed: boolean;
  markExportStale?: boolean;
}

export interface VideoGraphRevisionMutationResult<T> {
  value: T;
  changed: boolean;
  currentRevision: number;
}

/**
 * Acquire the project row before touching graph-owned rows. Every authoritative
 * graph writer uses this lock order so agent CAS, generation completion, healing,
 * and manual sequence edits cannot interleave or deadlock each other.
 */
export async function lockVideoGraphRevision(client: PoolClient, videoProjectId: string): Promise<number> {
  const project = await client.query<{ graph_revision: string | number }>(
    `SELECT graph_revision FROM video_projects WHERE id = $1 FOR UPDATE`,
    [videoProjectId],
  );
  if (!project.rows[0]) throw new NotFoundError("video_project", videoProjectId);
  return Number(project.rows[0].graph_revision);
}

/** Advance the revision for a real graph change while the project lock is held. */
export async function advanceVideoGraphRevision(
  client: PoolClient,
  videoProjectId: string,
  options: { markExportStale?: boolean } = {},
): Promise<number> {
  const updated = await client.query<{ graph_revision: string | number }>(
    `UPDATE video_projects
        SET graph_revision = graph_revision + 1,
            updated_at = NOW(),
            export_stale = CASE
              WHEN $2::boolean AND (
                final_export_asset_id IS NOT NULL OR EXISTS (
                  SELECT 1 FROM video_assets
                   WHERE video_project_id = $1 AND kind = 'final_export'
                )
              ) THEN true
              ELSE export_stale
            END
      WHERE id = $1
      RETURNING graph_revision`,
    [videoProjectId, options.markExportStale === true],
  );
  if (!updated.rows[0]) throw new NotFoundError("video_project", videoProjectId);
  return Number(updated.rows[0].graph_revision);
}

/** Transaction wrapper for graph writers that do not already own a transaction. */
export async function withVideoGraphRevisionMutation<T>(
  pool: PgPool,
  videoProjectId: string,
  mutate: (client: PoolClient) => Promise<VideoGraphRevisionMutation<T>>,
): Promise<VideoGraphRevisionMutationResult<T>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const baseRevision = await lockVideoGraphRevision(client, videoProjectId);
    const mutation = await mutate(client);
    const currentRevision = mutation.changed
      ? await advanceVideoGraphRevision(client, videoProjectId, {
          markExportStale: mutation.markExportStale,
        })
      : baseRevision;
    await client.query("COMMIT");
    return { value: mutation.value, changed: mutation.changed, currentRevision };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
