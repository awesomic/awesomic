import { type PersistedRootMessageRow, parsePersistedRootAuthor } from "@/agent/provider-auth/selection.ts";
import type { PgPool } from "@/db/pool.ts";
import { readScheduledFireMarker } from "@/scheduling/scheduled-fire-apps.ts";
import { isValidUUID } from "@/shared/index.ts";

interface AppTurnAuthor {
  /** Whose apps this turn may use; null = nobody. */
  authorId: string | null;
  /**
   * The creator of a scheduled fire whose instructions someone else last
   * changed: the fire runs without their apps, and the agent is told why.
   */
  appsWithheldFrom: string | null;
}

function contentRecord(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/**
 * The person whose connected apps a turn may use — derived from the turn's
 * message alone, never from the task's creator:
 * - a scheduled fire → the schedule's owner, but only when the fire's message
 *   says the owner wrote its instructions (`scheduling/scheduled-fire-apps.ts`);
 *   a fire someone else last edited gets nobody;
 * - a chat message or a question answer → the server-written `author` on it
 *   (for an answer: whoever answered);
 * - anything else (system continuations, notices, a message without an
 *   author, a detached or disabled person) → nobody, so no apps.
 *
 * Server-originated turns (`serverPrompt` / `serverFollowUp`) carry no message
 * of a person; the caller passes `serverOriginated` and gets nobody.
 */
export async function resolveAppTurnAuthorDetail(
  pool: PgPool,
  turn: { sessionId: string; messageId: string; serverOriginated?: boolean },
): Promise<AppTurnAuthor> {
  const nobody = { authorId: null, appsWithheldFrom: null };
  if (turn.serverOriginated) return nobody;
  if (!isValidUUID(turn.sessionId) || !isValidUUID(turn.messageId)) return nobody;
  const result = await pool.query<PersistedRootMessageRow & { schedule_owner: string | null }>(
    `SELECT am.id, am.session_id, s.task_id, am.role, am.message_type, am.content,
            (SELECT sr.created_by::text
               FROM scheduled_run_executions sre
               JOIN scheduled_runs sr ON sr.id = sre.scheduled_run_id
              WHERE sre.message_id = am.id
              LIMIT 1) AS schedule_owner
       FROM agent_messages am
       JOIN agent_sessions s ON s.id = am.session_id
      WHERE am.id = $1 AND am.session_id = $2 AND am.parent_id IS NULL AND am.subagent_id IS NULL`,
    [turn.messageId, turn.sessionId],
  );
  const row = result.rows[0];
  if (!row) return nobody;
  const messageAuthor =
    parsePersistedRootAuthor(row, { messageId: turn.messageId, sessionId: turn.sessionId, taskId: row.task_id })
      ?.userId ?? null;
  // A fire's message carries its apps verdict, written with its prompt. It is
  // read before the execution link, which lands after the turn is queued and
  // vanishes with a deleted schedule.
  const fire = row.role === "user" ? readScheduledFireMarker(contentRecord(row.content) ?? {}) : null;
  if (fire && !fire.appsEnabled) return { authorId: null, appsWithheldFrom: messageAuthor };
  // A fire whose execution row is not linked yet still carries the owner as its author.
  const authorId = (fire ? null : row.schedule_owner) ?? messageAuthor;
  if (!authorId || !isValidUUID(authorId)) return nobody;
  const person = await pool.query(`SELECT 1 FROM users WHERE id = $1 AND disabled = FALSE`, [authorId]);
  return (person.rowCount ?? 0) > 0 ? { authorId, appsWithheldFrom: null } : nobody;
}
