import type { PgPool } from "@/db/pool.ts";

/**
 * Team feature flag (`teams.feature_flags`) that lets members connect and use
 * custom proxy connections. Only app admins set it (PATCH /admin/teams/:teamId).
 */
export const CUSTOM_PROXY_TEAM_FLAG = "custom_proxy";

/**
 * SQL boolean: true when any team the user belongs to has the flag on.
 * `userIdSql` is a trusted SQL expression (a column or `$n`), never user input.
 */
export function customProxyEnabledForUserSql(userIdSql: string): string {
  return `EXISTS (
         SELECT 1 FROM memberships proxy_m JOIN teams proxy_t ON proxy_t.id = proxy_m.team_id
          WHERE proxy_m.user_id = ${userIdSql}
            AND proxy_t.feature_flags -> '${CUSTOM_PROXY_TEAM_FLAG}' = 'true'::jsonb)`;
}

export async function isCustomProxyEnabledForUser(pool: Pick<PgPool, "query">, userId: string): Promise<boolean> {
  const result = await pool.query<{ enabled: boolean }>(`SELECT ${customProxyEnabledForUserSql("$1")} AS enabled`, [
    userId,
  ]);
  return result.rows[0]?.enabled === true;
}
