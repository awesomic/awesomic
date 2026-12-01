import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { emitGroupChanges, type GroupHooks, validateMemberIds } from "./groups.ts";
import { teamPeopleForChat } from "./people.ts";

type Database = Pick<PgPool, "query">;
type GroupChange = "add" | "remove_self" | "remove_other";
/**
 * Any member adds people or leaves; removing someone else takes the group owner or a team
 * owner/admin. Returns the group's team, the pool new members come from.
 */
async function authorizeGroupManagement(
  db: Database,
  ctx: AuthContext,
  chatId: string,
  change: GroupChange,
): Promise<string> {
  // Serialize membership mutations on the chat row, including concurrent re-adds. The caller's
  // own membership is read only after the lock is held, so a removal that committed while this
  // call waited is seen (a joined read would keep the pre-lock snapshot of task_members).
  const locked = await db.query<{ team_id: string | null }>(
    "SELECT team_id FROM tasks WHERE id=$1 AND kind='group_chat' AND archived_at IS NULL FOR UPDATE",
    [chatId],
  );
  const teamId = locked.rows[0]?.team_id;
  if (!teamId) throw new NotFoundError("group chat", "not_found");
  const own = await db.query<{ role: string }>(
    "SELECT role FROM task_members WHERE task_id=$1 AND user_id=$2 AND left_at IS NULL",
    [chatId, ctx.userId],
  );
  const groupRole = own.rows[0]?.role;
  const team = await db.query<{ role: string }>(
    "SELECT role FROM memberships WHERE team_id=$1 AND user_id=$2 FOR SHARE",
    [teamId, ctx.userId],
  );
  const teamRole = team.rows[0]?.role;
  if (!groupRole || (!teamRole && ctx.userRole !== "admin")) throw new ForbiddenError("You cannot open this group");
  const moderator = groupRole === "owner" || teamRole === "owner" || teamRole === "admin" || ctx.userRole === "admin";
  if (change === "remove_other" && !moderator)
    throw new ForbiddenError("Only the group owner or a team admin can remove people");
  return teamId;
}
export async function addGroupMembers(
  pool: Pick<PgPool, "connect">,
  ctx: AuthContext,
  chatId: string,
  userIds: readonly string[],
  hooks: GroupHooks = {},
): Promise<{ added: string[]; already_member: string[]; not_in_team: string[] }> {
  const ids = validateMemberIds(userIds);
  const result = { added: [] as string[], already_member: [] as string[], not_in_team: [] as string[] };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const teamId = await authorizeGroupManagement(client, ctx, chatId, "add");
    const eligible = new Set((await teamPeopleForChat(client, teamId, ids, true)).map((p) => p.id));
    for (const userId of ids) {
      if (!eligible.has(userId)) {
        result.not_in_team.push(userId);
        continue;
      }
      const inserted = await client.query(
        `INSERT INTO task_members(task_id,user_id,role,invited_by) VALUES($1,$2,'member',$3)
         ON CONFLICT(task_id,user_id) DO UPDATE SET left_at=NULL, invited_by=EXCLUDED.invited_by, joined_at=NOW()
         WHERE task_members.left_at IS NOT NULL RETURNING user_id`,
        [chatId, userId, ctx.userId],
      );
      (inserted.rows[0] ? result.added : result.already_member).push(userId);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  await emitGroupChanges(
    hooks,
    result.added.map((id) => ({ chat_id: chatId, user_id: id, op: "add" })),
  );
  return result;
}
export async function removeGroupMember(
  pool: Pick<PgPool, "connect">,
  ctx: AuthContext,
  chatId: string,
  userId: string,
  hooks: GroupHooks = {},
): Promise<void> {
  if (!userId) throw new ValidationError("user_id is required");
  validateMemberIds([userId]);
  const client = await pool.connect();
  let removed = false;
  try {
    await client.query("BEGIN");
    await authorizeGroupManagement(client, ctx, chatId, userId === ctx.userId ? "remove_self" : "remove_other");
    const result = await client.query(
      "UPDATE task_members SET left_at=NOW() WHERE task_id=$1 AND user_id=$2 AND left_at IS NULL RETURNING user_id",
      [chatId, userId],
    );
    removed = result.rows.length > 0;
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (removed) await emitGroupChanges(hooks, [{ chat_id: chatId, user_id: userId, op: "remove" }]);
}
