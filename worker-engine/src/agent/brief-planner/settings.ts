/**
 * The brief planner's Admin switch (AWE-242).
 *
 * One row in `brief_planner_settings` (migration 408). The rollout lives in
 * the database, never in env: env holds secrets only. Off is today's flow
 * exactly — nothing in the planner runs and no plan is written.
 *
 * `enabled_since` is stamped the first time the switch is turned on and never
 * moves: it is the launch date the metrics of the later subtask counts from.
 */

import type { PgPool } from "@/db/pool.ts";

export interface BriefPlannerSettings {
  enabled: boolean;
  enabledSince: Date | null;
  updatedBy: string | null;
  updatedAt: Date | null;
}

interface SettingsRow {
  enabled: boolean;
  enabled_since: Date | null;
  updated_by: string | null;
  updated_at: Date | null;
}

function fromRow(row: SettingsRow | undefined): BriefPlannerSettings {
  // A missing row reads as the migration's seed: off.
  if (!row) return { enabled: false, enabledSince: null, updatedBy: null, updatedAt: null };
  return {
    enabled: row.enabled === true,
    enabledSince: row.enabled_since,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

export async function readBriefPlannerSettings(pool: PgPool): Promise<BriefPlannerSettings> {
  const { rows } = await pool.query<SettingsRow>(
    "SELECT enabled, enabled_since, updated_by, updated_at FROM brief_planner_settings WHERE id",
  );
  return fromRow(rows[0]);
}

/** Sets the switch; the first turn to `true` stamps `enabled_since`, and it never moves after. */
export async function writeBriefPlannerEnabled(
  pool: PgPool,
  enabled: boolean,
  updatedBy: string,
): Promise<BriefPlannerSettings> {
  const { rows } = await pool.query<SettingsRow>(
    `INSERT INTO brief_planner_settings (id, enabled, enabled_since, updated_by, updated_at)
     VALUES (true, $1::boolean, CASE WHEN $1::boolean THEN now() END, $2::uuid, now())
     ON CONFLICT (id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       enabled_since = COALESCE(brief_planner_settings.enabled_since, EXCLUDED.enabled_since),
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING enabled, enabled_since, updated_by, updated_at`,
    [enabled, updatedBy],
  );
  return fromRow(rows[0]);
}
