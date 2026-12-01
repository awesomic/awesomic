import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError } from "@/shared/index.ts";

export const HUMAN_MATCH_FLAG = "human_match";

/**
 * `teams.feature_flags` as Studio applies them, for a query `FROM teams`: the
 * stored flags, with Talent (`human_match`) on unless the team stored exactly
 * `false`. Talent is on by default for every team; the owner's Team settings
 * switch is the only way to turn it off, and a stored `false` wins for a team
 * connected to the Marketplace too. Every reader of the team's flags selects
 * this instead of the raw column, so `/auth/me`, Team settings, admin and the
 * Send gates all see the same answer. It names the table `teams`, so the query
 * must not alias it.
 */
export const EFFECTIVE_TEAM_FEATURE_FLAGS_SQL = `(COALESCE(teams.feature_flags, '{}'::jsonb) || jsonb_build_object(
    '${HUMAN_MATCH_FLAG}',
    COALESCE(teams.feature_flags -> '${HUMAN_MATCH_FLAG}', 'true'::jsonb) <> 'false'::jsonb
  ))`;

export async function isHumanMatchEnabled(pool: PgPool, teamId: string): Promise<boolean> {
  const result = await pool.query<{ feature_flags: unknown }>(
    `SELECT ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags FROM teams WHERE id = $1`,
    [teamId],
  );
  const raw = result.rows[0]?.feature_flags;
  const flags =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return {};
          }
        })()
      : raw;
  return typeof flags === "object" && flags !== null && (flags as Record<string, unknown>)[HUMAN_MATCH_FLAG] === true;
}

export async function assertHumanMatchEnabled(pool: PgPool, teamId: string): Promise<void> {
  if (!(await isHumanMatchEnabled(pool, teamId)))
    throw new ForbiddenError("Talent tasks are not enabled for this team");
}
