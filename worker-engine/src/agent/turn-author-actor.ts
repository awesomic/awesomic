import { loadPersistedRootAuthor } from "@/agent/provider-auth/selection.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID } from "@/shared/validation.ts";

/** One exact turn: the user message that started it, in its session and chat. */
export interface TurnRef {
  taskId: string;
  sessionId: string;
  messageId: string;
}

/**
 * The person whose access an agent tool uses during one turn. Roles are read
 * from `users` and from the membership in the chat's team, never from tool input.
 */
export interface TurnActor {
  userId: string;
  userRole: "admin" | "user";
  /** Role in the chat's team; null when the person is not (or no longer) a member. */
  teamRole: "owner" | "admin" | "member" | null;
}

const TEAM_ROLES = ["owner", "admin", "member"] as const;

/**
 * Who a turn acts for: the author the API wrote onto the turn's own user
 * message (`loadPersistedRootAuthor`), resolved to an enabled user. It is never
 * the chat's creator: any project editor can send a turn into a chat someone
 * else started, and that turn must not borrow the creator's private projects,
 * schedules, or team role. A turn with no such author has no actor, and the
 * tools that need one fail closed.
 */
export async function resolveTurnActor(pool: PgPool, turn: TurnRef): Promise<TurnActor | null> {
  if (!isValidUUID(turn.taskId) || !isValidUUID(turn.sessionId) || !isValidUUID(turn.messageId)) return null;
  const author = await loadPersistedRootAuthor(pool, turn);
  if (!author) return null;
  const result = await pool.query<{ user_role: string | null; team_role: string | null; external: boolean }>(
    `SELECT u.role AS user_role, m.role AS team_role,
            COALESCE(jsonb_typeof(am.content->'author'->'via') = 'object', FALSE) AS external
       FROM users u
       JOIN tasks t ON t.id = $2
       JOIN agent_messages am ON am.id = $3
       LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = t.team_id
      WHERE u.id = $1 AND u.disabled = FALSE`,
    [author.userId, turn.taskId, turn.messageId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const teamRole = TEAM_ROLES.find((role) => role === row.team_role) ?? null;
  // A message sent through an external connection (`author.via`) never carries
  // the account's Studio admin role, matching `externalPrincipal`.
  const userRole = row.user_role === "admin" && !row.external ? "admin" : "user";
  return { userId: author.userId, userRole, teamRole };
}
