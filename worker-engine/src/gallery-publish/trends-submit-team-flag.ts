import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError } from "@/shared/errors.ts";

/**
 * Team feature flag (`teams.feature_flags`) that lets a team's members submit
 * work to the public gallery (Trends). Off unless an app admin turns it on
 * (PATCH /admin/teams/:teamId), so public content stays first-party.
 */
export const TRENDS_SUBMIT_TEAM_FLAG = "trends_submit";

export const TRENDS_SUBMIT_FORBIDDEN_MESSAGE = "Submitting to Trends isn't available for your team";

/**
 * True when the caller's active team has the flag on. The active team is the
 * one whose flags `/auth/me` sends the UI, so the server and the hidden submit
 * buttons agree. No active team means no submissions.
 */
export async function isTrendsSubmitEnabled(pool: Pick<PgPool, "query">, teamId: string | null): Promise<boolean> {
  if (!teamId) return false;
  const result = await pool.query<{ enabled: boolean }>(
    `SELECT COALESCE(feature_flags -> '${TRENDS_SUBMIT_TEAM_FLAG}' = 'true'::jsonb, false) AS enabled
       FROM teams WHERE id = $1`,
    [teamId],
  );
  return result.rows[0]?.enabled === true;
}

/** 403 unless the caller's active team may submit to Trends. */
export async function assertTrendsSubmitEnabled(pool: Pick<PgPool, "query">, teamId: string | null): Promise<void> {
  if (!(await isTrendsSubmitEnabled(pool, teamId))) throw new ForbiddenError(TRENDS_SUBMIT_FORBIDDEN_MESSAGE);
}
