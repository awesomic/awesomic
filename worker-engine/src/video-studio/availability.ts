/**
 * The Admin -> Infra switch for Video Studio, one row in `video_studio_settings` (migration 433).
 *
 * Video Studio is hidden in production until an admin turns it on. Every reader fails closed: a
 * missing row, a failed read or a non-boolean value all mean off. The UI gets the value on the
 * signed-in user payload (`GET /auth/me`), and the agent runtime reads it before it exposes the
 * `video_studio` tools or tells anyone to open the Video tab.
 */

import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("video-studio-availability");

export interface VideoStudioSettings {
  enabled: boolean;
  updatedBy: string | null;
  /** Display name of the admin who last changed it, falling back to their email. */
  updatedByName: string | null;
  updatedAt: Date | null;
}

interface SettingsRow {
  video_studio_enabled: boolean;
  updated_by: string | null;
  updated_by_name: string | null;
  updated_at: Date | null;
}

const READ_SQL = `SELECT s.video_studio_enabled, s.updated_by, COALESCE(NULLIF(u.name, ''), u.email) AS updated_by_name, s.updated_at
   FROM video_studio_settings s
   LEFT JOIN users u ON u.id = s.updated_by
  WHERE s.id`;

function fromRow(row: SettingsRow | undefined): VideoStudioSettings {
  // A missing row reads as the migration's seed: off.
  if (!row) return { enabled: false, updatedBy: null, updatedByName: null, updatedAt: null };
  return {
    enabled: row.video_studio_enabled === true,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by_name,
    updatedAt: row.updated_at,
  };
}

export async function readVideoStudioSettings(pool: PgPool): Promise<VideoStudioSettings> {
  const { rows } = await pool.query<SettingsRow>(READ_SQL);
  return fromRow(rows[0]);
}

/**
 * Whether Video Studio is on, for callers that only need the answer. A failed read is off, never
 * a thrown error: the user payload and the agent runtime must keep working with it hidden.
 */
export async function readVideoStudioEnabled(pool: PgPool): Promise<boolean> {
  try {
    return (await readVideoStudioSettings(pool)).enabled;
  } catch (error) {
    log.warn("video studio setting unreadable; treating Video Studio as off", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Sets the switch and records who changed it; the row is created when the seed is missing. */
export async function writeVideoStudioEnabled(
  pool: PgPool,
  enabled: boolean,
  updatedBy: string,
): Promise<VideoStudioSettings> {
  await pool.query(
    `INSERT INTO video_studio_settings (id, video_studio_enabled, updated_by, updated_at)
     VALUES (true, $1::boolean, $2::uuid, now())
     ON CONFLICT (id) DO UPDATE SET
       video_studio_enabled = EXCLUDED.video_studio_enabled,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [enabled, updatedBy],
  );
  return readVideoStudioSettings(pool);
}
