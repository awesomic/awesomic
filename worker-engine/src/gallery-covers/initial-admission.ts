import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { admitGalleryCoverRender } from "./lifecycle.ts";

/** Called only after an approval mutation; public/list reads never admit work. */
export async function admitInitialGalleryCover(args: {
  pool: PgPool;
  galleryItemId: string;
  sourcePublishId: string;
  requestedBy: string | null;
}): Promise<void> {
  const current = await args.pool.query<{ active_publish_id: string }>(
    `SELECT gi.active_publish_id
       FROM gallery_items gi
       JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
      WHERE gi.id = $1 AND gi.status = 'approved' AND gi.is_published = TRUE
        AND gp.id = $2 AND gp.gallery_item_id = gi.id AND gp.status = 'ready'
      LIMIT 1`,
    [args.galleryItemId, args.sourcePublishId],
  );
  if (!current.rows[0]) return;
  await admitGalleryCoverRender(args.pool, {
    galleryItemId: args.galleryItemId,
    requestedBy: args.requestedBy,
    idempotencyKey: `approval:${args.sourcePublishId}`,
  });
}

/** Reconciles only mutation-owned outbox rows; public/list reads never call this. */
export async function drainInitialGalleryCoverAdmission(pool: PgPool): Promise<"idle" | "admitted" | "retry"> {
  const leaseToken = randomUUID();
  const claimed = await pool.query<{
    id: string;
    gallery_item_id: string;
    source_publish_id: string;
    requested_by: string | null;
  }>(
    `WITH candidate AS (
       SELECT id FROM gallery_cover_admission_jobs
        WHERE next_attempt_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
        ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
     )
     UPDATE gallery_cover_admission_jobs j
        SET attempts = attempts + 1, lease_token = $1,
            lease_expires_at = NOW() + INTERVAL '5 minutes', updated_at = NOW()
       FROM candidate WHERE j.id = candidate.id
     RETURNING j.id, j.gallery_item_id, j.source_publish_id, j.requested_by`,
    [leaseToken],
  );
  const job = claimed.rows[0];
  if (!job) return "idle";
  try {
    await admitInitialGalleryCover({
      pool,
      galleryItemId: job.gallery_item_id,
      sourcePublishId: job.source_publish_id,
      requestedBy: job.requested_by,
    });
    await pool.query(`DELETE FROM gallery_cover_admission_jobs WHERE id = $1 AND lease_token = $2`, [
      job.id,
      leaseToken,
    ]);
    return "admitted";
  } catch {
    const released = await pool.query(
      `UPDATE gallery_cover_admission_jobs
          SET lease_token = NULL, lease_expires_at = NULL,
              next_attempt_at = NOW() + (LEAST(3600, POWER(2, LEAST(attempts, 12))) * INTERVAL '1 second'),
              last_error_code = 'admission_failed', updated_at = NOW()
        WHERE id = $1 AND lease_token = $2`,
      [job.id, leaseToken],
    );
    if ((released.rowCount ?? 0) !== 1) throw new Error("gallery cover admission lease was lost");
    return "retry";
  }
}
