import type { PgPool } from "@/db/pool.ts";

export type TeamMemberRole = "member" | "owner";

/**
 * Writes a member's team role. An owner is never spend-limited and runs the team's models, so promotion
 * drops any limit and model narrowing rather than leaving one to keep restricting them (they cannot edit
 * their own membership) or to come back, stale, on demotion. Demoting an owner also drops the list:
 * readers ignore an owner's stored list, so one written before that rule would otherwise reappear unseen
 * on the new member. Owners and admins see the whole team, so promotion also leaves the group.
 * On the right of SET, `role` is the row's value before this update.
 *
 * The caller owns who may do this; this is only the write. Returns whether a membership row matched.
 */
export async function setTeamMemberRole(
  pool: PgPool,
  input: { teamId: string; userId: string; role: TeamMemberRole },
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE memberships
     SET role = $1,
         group_id = CASE WHEN $1 = 'member' THEN group_id ELSE NULL END,
         spend_limit_usd = CASE WHEN $1 = 'owner' THEN NULL ELSE spend_limit_usd END,
         spend_limit_since = CASE WHEN $1 = 'owner' THEN NULL ELSE spend_limit_since END,
         allowed_agent_models = CASE WHEN $1 = 'owner' OR role = 'owner' THEN NULL ELSE allowed_agent_models END
     WHERE user_id = $2 AND team_id = $3`,
    [input.role, input.userId, input.teamId],
  );
  return (result.rowCount ?? 0) > 0;
}
