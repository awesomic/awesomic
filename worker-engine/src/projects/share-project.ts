import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { type ProjectCollaboratorRole, recordProjectActivity } from "./collaboration.ts";

/**
 * Shares a project with a teammate: the owner's share wins over a Marketplace grant row the teammate
 * holds, so it becomes theirs to keep and the end of that assignment no longer takes it away.
 * The caller owns who may share; this checks the target (not the owner, a member of the project's team)
 * and writes the row and its activity entry.
 */
export async function addProjectCollaborator(
  pool: PgPool,
  input: {
    projectId: string;
    projectTeamId: string;
    projectCreatedBy: string | null;
    userId: string;
    role: ProjectCollaboratorRole;
    actorUserId: string;
  },
): Promise<void> {
  if (input.projectCreatedBy === input.userId) {
    throw new ValidationError("project owner already has access");
  }

  const membership = await pool.query<{ id: string }>(
    `SELECT m.user_id AS id
       FROM memberships m
      WHERE m.team_id = $1 AND m.user_id = $2`,
    [input.projectTeamId, input.userId],
  );
  if (!membership.rows[0]) {
    throw new NotFoundError("team_member", input.userId);
  }

  await pool.query(
    `INSERT INTO project_collaborators (project_id, user_id, role, added_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, user_id)
     DO UPDATE SET role = EXCLUDED.role, added_by = EXCLUDED.added_by, source = 'manual', updated_at = NOW()`,
    [input.projectId, input.userId, input.role, input.actorUserId],
  );
  await recordProjectActivity(pool, {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    entityKind: "share",
    entityId: input.projectId,
    action: "permission_changed",
    summary: `Granted ${input.role} access to teammate`,
    metadata: { user_id: input.userId, role: input.role },
  });
}
