import type { PgPool } from "@/db/pool.ts";
import { authorizeTaskAccess, type TaskAccessSeed } from "@/projects/collaboration.ts";

export interface CommentAuthorship {
  id: string;
  author_id: string | null;
  guest_id: string | null;
}

interface AuthorActorRow {
  user_id: string;
  user_role: string;
  team_id: string | null;
  team_role: string | null;
}

/**
 * Ids of the comments written by someone outside the task's project: an
 * anonymous guest, or a signed-in user who reached a publicly shared preview
 * without project access. Membership is checked now, on the same access model
 * as the chat, so a removed collaborator's comments count as outside too.
 * A row with neither author nor guest predates authorship and belongs to the
 * chat owner.
 */
export async function findOutsiderCommentIds(
  pool: Pick<PgPool, "query">,
  task: TaskAccessSeed,
  comments: readonly CommentAuthorship[],
): Promise<Set<string>> {
  const outsiders = new Set(comments.filter((c) => c.guest_id !== null).map((c) => c.id));
  const authorIds = [
    ...new Set(comments.filter((c) => c.guest_id === null && c.author_id !== null).map((c) => c.author_id)),
  ];
  if (authorIds.length === 0) return outsiders;

  const actors = await pool.query<AuthorActorRow>(
    `SELECT u.id AS user_id, u.role AS user_role, tm.team_id, tm.role AS team_role
       FROM users u
       LEFT JOIN memberships tm ON tm.user_id = u.id AND tm.team_id = u.team_id
      WHERE u.id = ANY($1::uuid[])`,
    [authorIds],
  );
  const members = new Set<string>();
  for (const actor of actors.rows) {
    const ctx = { userId: actor.user_id, userRole: actor.user_role, teamId: actor.team_id, teamRole: actor.team_role };
    if (await authorizeTaskAccess(pool, task, ctx, "view")) members.add(actor.user_id);
  }
  for (const comment of comments) {
    if (comment.guest_id === null && comment.author_id !== null && !members.has(comment.author_id)) {
      outsiders.add(comment.id);
    }
  }
  return outsiders;
}
