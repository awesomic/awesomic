import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import type { InboxRow, NeedsYouByZone } from "@/shared/types/chat-v1.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { NEEDS_YOU_GROUPED_SQL, NEEDS_YOU_TYPES, NEEDS_YOU_ZONES_SQL, type NeedsYouType } from "./needs-you-sql.ts";

export function parseNeedsYouCursor(cursor: string | null): [string | null, string | null, string | null] {
  if (!cursor) return [null, null, null];
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      typeof value[0] !== "string" ||
      !Number.isFinite(Date.parse(value[0])) ||
      !(NEEDS_YOU_TYPES as readonly string[]).includes(value[1]) ||
      !isValidUUID(value[2])
    )
      throw Error();
    return value as [string, string, string];
  } catch {
    throw new ValidationError("Invalid inbox cursor");
  }
}
/** The badge per sidebar zone: Tasks (agent chats), Messages as a number, and Messages as plain-unread dots. */
export async function countNeedsYouZones(pool: Pick<PgPool, "query">, userId: string): Promise<NeedsYouByZone> {
  const row = (await pool.query<NeedsYouByZone>(NEEDS_YOU_ZONES_SQL, [userId])).rows[0];
  return { tasks: row?.tasks ?? 0, messages: row?.messages ?? 0, messages_dot: row?.messages_dot ?? 0 };
}
/** The whole badge: every zone added up. */
export const needsYouTotal = (zones: NeedsYouByZone): number => zones.tasks + zones.messages + zones.messages_dot;
type Group = {
  type: NeedsYouType;
  chat_id: string;
  count: number;
  created_at: Date;
  cursor_created_at: string;
  target_id: string;
  sub: string;
  actor_id: string | null;
  provider: string | null;
  model: string | null;
  kind: InboxRow["chat"]["kind"];
  title: string | null;
  parent_task_id: string | null;
  parent_title: string | null;
  last_activity_at: Date;
  actor_name: string;
  avatar_url: string | null;
};
const AGENT_CHAT_KINDS: ReadonlySet<InboxRow["chat"]["kind"]> = new Set(["agent", "thread"]);
export async function listNeedsYou(
  pool: Pick<PgPool, "query">,
  userId: string,
  cursor: string | null,
): Promise<{ needs_you: number; by_zone: NeedsYouByZone; rows: InboxRow[]; next_cursor: string | null }> {
  const after = parseNeedsYouCursor(cursor);
  const [result, by_zone] = await Promise.all([
    pool.query<Group>(NEEDS_YOU_GROUPED_SQL, [userId, ...after]),
    countNeedsYouZones(pool, userId),
  ]);
  const page = result.rows.slice(0, 50),
    last = page.at(-1);
  return {
    needs_you: needsYouTotal(by_zone),
    by_zone,
    rows: page.map(
      (r): InboxRow => ({
        type: r.type,
        chat: {
          id: r.chat_id,
          kind: r.kind,
          title: r.title ?? "Conversation",
          ...(r.parent_task_id ? { parent_id: r.parent_task_id, parent_title: r.parent_title ?? "" } : {}),
        },
        // An agent speaks for a question, and for an agent chat or thread no person wrote the newest line
        // of. Anyone else without a user row (a deleted account) is a "Former member".
        actor:
          r.type === "question" || (r.type === "unread" && r.actor_id === null && AGENT_CHAT_KINDS.has(r.kind))
            ? { kind: "agent", provider: r.provider ?? "agent", model: r.model ?? "" }
            : { kind: "person", id: r.actor_id ?? "", name: r.actor_name, avatar_url: r.avatar_url },
        count: r.count,
        sub: r.sub,
        created_at: r.created_at.toISOString(),
        target_id: r.target_id,
        last_activity_at: r.last_activity_at.toISOString(),
      }),
    ),
    next_cursor:
      result.rows.length > 50 && last
        ? Buffer.from(JSON.stringify([last.cursor_created_at, last.type, last.chat_id])).toString("base64url")
        : null,
  };
}
