import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { projectVisibleToChatUserSql } from "@/projects/chat-access.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";
export interface DirectChat {
  id: string;
  kind: "dm";
  title: string | null;
  dm_key: string;
}
export function dmKey(a: string, b: string): string {
  return [a.toLowerCase(), b.toLowerCase()].sort().join(":");
}
export async function createDirectChat(
  pool: Pick<PgPool, "connect">,
  ctx: AuthContext,
  peerId: string,
): Promise<{ chat: DirectChat; created: boolean }> {
  if (!isValidUUID(peerId) || !isValidUUID(ctx.userId) || !peerId || peerId.toLowerCase() === ctx.userId.toLowerCase())
    throw new ValidationError("user_id must identify another user");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const a = await c.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM memberships a JOIN memberships b ON b.team_id=a.team_id WHERE a.user_id=$1 AND b.user_id=$2) OR EXISTS (SELECT 1 FROM projects cv_common WHERE cv_common.status='active' AND ${projectVisibleToChatUserSql("cv_common.id", "$1")} AND ${projectVisibleToChatUserSql("cv_common.id", "$2")}) AS ok`,
      [ctx.userId, peerId],
    );
    if (!a.rows[0]?.ok) throw new NotFoundError("user", "not_found");
    const key = dmKey(ctx.userId, peerId);
    const ins = await c.query<{ id: string }>(
      `INSERT INTO tasks (team_id, kind, title, created_by, dm_key) VALUES ($1,'dm',NULL,$2,$3) ON CONFLICT (dm_key) WHERE dm_key IS NOT NULL DO NOTHING RETURNING id`,
      [ctx.teamId, ctx.userId, key],
    );
    const row = ins.rows[0] ?? (await c.query<{ id: string }>(`SELECT id FROM tasks WHERE dm_key=$1`, [key])).rows[0];
    if (!row) throw new NotFoundError("chat", "not_found");
    await c.query(
      `INSERT INTO task_members (task_id,user_id,role,joined_at) VALUES ($1,$2,'owner',NOW()),($1,$3,'member',NOW()) ON CONFLICT (task_id,user_id) DO NOTHING`,
      [row.id, ctx.userId, peerId],
    );
    await c.query("COMMIT");
    return { chat: { id: row.id, kind: "dm", title: null, dm_key: key }, created: ins.rowCount === 1 };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
