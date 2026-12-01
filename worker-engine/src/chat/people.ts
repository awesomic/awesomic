import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { type ChatAccessSeed, canOpenChat } from "@/projects/chat-access.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import { ForbiddenError, NotFoundError } from "@/shared/errors.ts";

interface ChatPerson {
  id: string;
  name: string | null;
  /** Null for a reader whose team scope hides teammates' work; names stay, so they can still chat. */
  email: string | null;
  avatar_url: string | null;
  job_title: string | null;
  is_talent: boolean;
}
type Database = Pick<PgPool, "query">;

/**
 * Members of a team, the pool a group's people come from. `ids` narrows the set (eligibility
 * checks); `lockMemberships` holds the rows until commit so a removal cannot race an invite.
 */
export async function teamPeopleForChat(
  db: Database,
  teamId: string,
  ids?: readonly string[],
  lockMemberships = false,
): Promise<ChatPerson[]> {
  return (
    await db.query<ChatPerson>(
      `SELECT u.id,u.name,u.email,u.avatar_url,u.job_title,
      EXISTS(SELECT 1 FROM marketplace_talent_identities ti WHERE ti.user_id=u.id) AS is_talent
      FROM memberships m JOIN users u ON u.id=m.user_id
      WHERE m.team_id=$1 ${ids ? "AND u.id=ANY($2::uuid[])" : ""}
      ORDER BY lower(COALESCE(u.name,u.email)),u.id ${lockMemberships ? "FOR SHARE OF m" : ""}`,
      ids ? [teamId, ids] : [teamId],
    )
  ).rows;
}

/**
 * Everyone the viewer can message or add to a group: the other members of their current team.
 * A chat address book, so the team's "see teammates' work" scope does not narrow it.
 */
export async function listChatPeople(db: Database, ctx: AuthContext): Promise<ChatPerson[]> {
  if (!ctx.teamId) throw new ForbiddenError("Join a team to start a chat");
  // Current-team context alone must never resurrect a removed membership.
  const membership = await db.query("SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2", [
    ctx.teamId,
    ctx.userId,
  ]);
  if (!membership.rows[0]) throw new ForbiddenError("You are no longer a member of this team");
  return withoutHiddenEmails(
    db,
    ctx,
    ctx.teamId,
    (await teamPeopleForChat(db, ctx.teamId)).filter((person) => person.id !== ctx.userId),
  );
}

/** Teammates' emails follow the team roster's rule: a member scoped to their own work sees none. */
async function withoutHiddenEmails(
  db: Database,
  ctx: AuthContext,
  teamId: string,
  people: ChatPerson[],
): Promise<ChatPerson[]> {
  if (await canSeeTeammatesWork(db, teamId, ctx)) return people;
  return people.map((person) => ({ ...person, email: null }));
}

/**
 * The people who can join a group: the other members of the group's own team, which can differ
 * from the viewer's current team when they belong to several. Only someone who can open the
 * group sees its address book.
 */
export async function listGroupPeople(db: Database, ctx: AuthContext, chat: ChatAccessSeed): Promise<ChatPerson[]> {
  if (chat.kind !== "group_chat" || !chat.teamId) throw new NotFoundError("group chat", "not_found");
  if (!(await canOpenChat(db, chat, ctx))) throw new NotFoundError("group chat", "not_found");
  const teamId = chat.teamId;
  return withoutHiddenEmails(
    db,
    ctx,
    teamId,
    (await teamPeopleForChat(db, teamId)).filter((person) => person.id !== ctx.userId),
  );
}
