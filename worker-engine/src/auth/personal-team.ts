/**
 * Ensure every authenticated user is a member of at least one team.
 *
 * Without this, a user whose email domain is not in any team's
 * `domain_allowlist` ends up with `users.team_id = NULL` and zero
 * memberships → `withAuth` resolves `ctx.teamId = null` → every
 * project-scoped route throws `NotFoundError("project", "not_found")`
 * (project-access.ts:57). Symptoms hit by the user:
 *   - "Couldn't create project: project not found: not_found" on POST /projects
 *   - "project not found: not_found" banner on the inbox/chats page
 *
 * Fix: after the domain-allowlist auto-join runs, if the user still has
 * no team, create a personal workspace with the user as `owner` and set
 * it as their default team. Idempotent — safe to call repeatedly.
 */

import { NEW_TEAM_IS_PLAN_PER_MEMBER } from "@/billing/plan-per-member.ts";
import type { PgPool } from "@/db/pool.ts";

interface EnsureUserHasTeamArgs {
  userId: string;
  name: string | null;
  email: string;
}

export async function ensureUserHasTeam(pool: PgPool, args: EnsureUserHasTeamArgs): Promise<string> {
  const existing = await pool.query<{ team_id: string }>(
    `SELECT tm.team_id
       FROM memberships tm
      WHERE tm.user_id = $1
      LIMIT 1`,
    [args.userId],
  );
  const existingTeamId = existing.rows[0]?.team_id;
  if (existingTeamId) {
    await pool.query(`UPDATE users SET team_id = $1 WHERE id = $2 AND team_id IS NULL`, [existingTeamId, args.userId]);
    return existingTeamId;
  }

  const displayName = (args.name ?? "").trim() || args.email.split("@")[0] || "Workspace";
  const teamName = `${displayName}'s Workspace`;
  // Slug is UNIQUE (migrations/014). user_id is unique → personal-<uuid> is unique.
  const slug = `personal-${args.userId}`;

  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO teams (name, slug, plan_per_member)
     VALUES ($1, $2, $3)
     ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
     RETURNING id`,
    [teamName, slug, NEW_TEAM_IS_PLAN_PER_MEMBER],
  );
  const teamId = inserted.rows[0]!.id;

  await pool.query(
    `INSERT INTO memberships (user_id, team_id, role)
     VALUES ($1, $2, 'owner')
     ON CONFLICT (user_id, team_id) DO NOTHING`,
    [args.userId, teamId],
  );
  await pool.query(`UPDATE users SET team_id = $1 WHERE id = $2 AND team_id IS NULL`, [teamId, args.userId]);

  return teamId;
}
