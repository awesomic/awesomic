import type { PgPool } from "../db/pool.ts";

/** Select a newly joined team in place of signup's personal workspace only. */
export async function adoptJoinedTeam(pool: Pick<PgPool, "query">, userId: string, teamId: string): Promise<void> {
  // Signup always creates a default team. The old NULL-only update left later
  // organization memberships invisible to both auth and the billing gate.
  // Keep selection atomic and preserve an existing organization and all data.
  await pool.query(
    `UPDATE users u SET team_id = $1
     WHERE u.id = $2
       AND EXISTS (SELECT 1 FROM memberships joined WHERE joined.user_id = u.id AND joined.team_id = $1)
       AND (u.team_id IS NULL OR EXISTS (
         SELECT 1 FROM teams personal
         JOIN memberships owned ON owned.team_id = personal.id AND owned.user_id = u.id AND owned.role = 'owner'
         WHERE personal.id = u.team_id AND personal.slug = 'personal-' || u.id::text
       ))`,
    [teamId, userId],
  );
}

/**
 * Accept the invitation a person signed up from, once the address it was sent to is
 * theirs: still pending, unexpired, and addressed to exactly that email. Its team
 * then replaces the empty signup workspace as their active team. Only this one
 * invitation — the link they followed — is accepted; any other invitation to the
 * address keeps waiting for its Join, so nobody lands in a team they did not choose.
 */
export async function acceptSignupInvitation(
  pool: Pick<PgPool, "query">,
  user: { id: string; email: string },
  invitationToken: string,
): Promise<string | null> {
  const accepted = await pool.query<{ team_id: string }>(
    `WITH accepted AS (
       UPDATE invitations SET status = 'accepted', accepted_at = NOW()
        WHERE token = $3 AND lower(email) = lower($2) AND status = 'pending' AND expires_at > NOW()
        RETURNING team_id, role, invited_by
     ), joined AS (
       INSERT INTO memberships (user_id, team_id, role, invited_by)
       SELECT $1, team_id, role, invited_by FROM accepted
       ON CONFLICT (user_id, team_id) DO NOTHING
     )
     SELECT team_id FROM accepted`,
    [user.id, user.email, invitationToken],
  );
  const teamId = accepted.rows[0]?.team_id ?? null;
  if (teamId) await adoptJoinedTeam(pool, user.id, teamId);
  return teamId;
}

/**
 * Whether `acceptSignupInvitation` would accept this invitation for `email` now (the same
 * predicate, read-only): a sign-up that waits for email verification accepts it only then.
 */
export async function isAcceptableSignupInvitation(
  pool: Pick<PgPool, "query">,
  email: string,
  invitationToken: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM invitations
      WHERE token = $2 AND lower(email) = lower($1) AND status = 'pending' AND expires_at > NOW()`,
    [email, invitationToken],
  );
  return rows.length > 0;
}
