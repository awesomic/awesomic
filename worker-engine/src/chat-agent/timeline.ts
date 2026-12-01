import { Buffer } from "node:buffer";
import { toPublicAgentEnvelope } from "@/agent/public-agent-envelope.ts";
import { serializeTaskConversationRow, type TaskConversationDisplayItem } from "@/agent/task-conversation-display.ts";
import { loadTaskConversationRows, type TaskConversationRow } from "@/agent/task-conversation-query.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskViewer } from "@/api/middleware/require-owner.ts";
import { chatMessageAttachmentsSql } from "@/chat/message-attachments.ts";
import { mapReplyQuote, replyQuoteSql } from "@/chat/messages.ts";
import type { PgPool } from "@/db/pool.ts";
import { projectChatDeliveryInputSql } from "@/projects/project-chat-delivery-input.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import type { Msg, SystemEvent } from "@/shared/types/chat-v1.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";

export type TimelineMsg = Msg & {
  key: string;
  origin: "chat" | "agent";
  /** Existing public renderer payload preserves tools, media receipts and settlement notices. */
  agent_display?: TaskConversationDisplayItem;
  answered_by_name?: string;
  /** Existing public session-event payload for tool/thinking rows not projected by the transcript serializer. */
  agent_event?: AgentEventEnvelope;
};
interface Cursor {
  created_at: string;
  origin: "chat" | "agent";
  id: string;
}
function parseCursor(value: string): Cursor {
  try {
    if (value.length > 1024) throw new Error();
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString()) as Cursor;
    if (
      !isValidUUID(cursor.id) ||
      !["chat", "agent"].includes(cursor.origin) ||
      typeof cursor.created_at !== "string" ||
      !Number.isFinite(Date.parse(cursor.created_at))
    )
      throw new Error();
    return cursor;
  } catch {
    throw new ValidationError("Invalid timeline cursor");
  }
}

/** Shared by 1:1 chats and threads; never expose raw provider/tool input content. */
export function mapAgentTimelineMessage(
  row: TaskConversationRow,
  input: { chatId: string; provider: string; model?: string | null },
): TimelineMsg | null {
  if (row.subagentId !== null) return null;
  const display = serializeTaskConversationRow(row, { includeAuthor: true });
  const content = row.content as Record<string, unknown> | null;
  const preserveEvent =
    ["thinking", "tool_use", "tool_result", "sub_agent"].includes(row.messageType) &&
    content !== null &&
    typeof content === "object" &&
    content.type === row.messageType;
  if (!display && !preserveEvent) return null;
  const person = row.role === "user";
  const author = person && display && "author" in display && display.author ? display.author : null;
  const body = display && "text" in display && typeof display.text === "string" ? display.text : "";
  return {
    id: row.id,
    key: `agent:${row.id}`,
    origin: "agent",
    chat_id: input.chatId,
    source: person ? "person" : "agent",
    author: person
      ? author && !author.detached && author.id
        ? { kind: "person", id: author.id, name: author.name, avatar_url: author.avatar_url }
        : null
      : {
          kind: "agent",
          provider: input.provider,
          model: display?.type === "message" ? (display.model ?? input.model ?? "") : (input.model ?? ""),
        },
    body,
    mentions: [],
    created_at: row.createdAt.toISOString(),
    edited_at: null,
    deleted: false,
    ...(display ? { agent_display: display } : {}),
    ...(preserveEvent
      ? {
          agent_event: toPublicAgentEnvelope({
            id: row.id,
            session_id: row.sessionId,
            seq: row.seq,
            role: row.role,
            message_type: row.messageType,
            content: row.content,
            parent_id: row.parentId,
            subagent_id: row.subagentId,
            created_at: row.createdAt,
          } as AgentEventEnvelope),
        }
      : {}),
  };
}
interface ChatRow {
  id: string;
  task_id: string;
  kind: "message" | "system";
  author_user_id: string | null;
  body: string;
  metadata: Record<string, unknown>;
  author_name: string | null;
  avatar_url: string | null;
  mentions: Msg["mentions"];
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  attachments?: NonNullable<Msg["attachments"]>;
  reply_to_message_id?: string | null;
  reply_to?: { author_name: string | null; body: string; deleted: boolean; edited_at: string | null } | null;
}
export function mapPersonTimelineMessage(row: ChatRow): TimelineMsg {
  const metadata = row.metadata;
  const system =
    row.kind === "system"
      ? {
          event: metadata.event as SystemEvent["event"],
          user_ids: Array.isArray(metadata.user_ids)
            ? metadata.user_ids.filter((id): id is string => typeof id === "string")
            : typeof metadata.user_id === "string"
              ? [metadata.user_id]
              : [],
          ...(typeof metadata.invited_by === "string" ? { invited_by: metadata.invited_by } : {}),
          ...(typeof metadata.by === "string" ? { by: metadata.by } : {}),
        }
      : undefined;
  return {
    id: row.id,
    key: `chat:${row.id}`,
    origin: "chat",
    chat_id: row.task_id,
    source: row.kind === "system" ? "system" : "person",
    author:
      row.kind === "system" || !row.author_user_id
        ? null
        : {
            kind: "person",
            id: row.author_user_id,
            name: row.author_name ?? "Former member",
            avatar_url: row.avatar_url,
          },
    body: row.deleted_at ? "" : row.body,
    mentions: row.deleted_at ? [] : row.mentions,
    created_at: row.created_at.toISOString(),
    edited_at: row.edited_at?.toISOString() ?? null,
    deleted: row.deleted_at !== null,
    ...(system ? { system } : {}),
    ...(!row.deleted_at && row.attachments?.length ? { attachments: row.attachments } : {}),
    ...(!row.deleted_at && row.reply_to_message_id ? { reply_to: mapReplyQuote(row) } : {}),
  };
}
export async function getChatTimeline(
  pool: PgPool,
  ctx: AuthContext,
  chatId: string,
  input: { before?: string; cursor?: string; limit?: number } = {},
): Promise<{ root: TimelineMsg | null; items: TimelineMsg[]; next_cursor: string | null }> {
  if (!isValidUUID(chatId)) throw new ValidationError("chat id must be a UUID");
  await requireTaskViewer(pool, chatId, ctx);
  const chat = (
    await pool.query<{ kind: string; root_message_id: string | null }>(
      "SELECT kind,root_message_id FROM tasks WHERE id=$1 AND archived_at IS NULL",
      [chatId],
    )
  ).rows[0];
  if (!chat) throw new NotFoundError("chat", chatId);
  if (chat.kind !== "thread" && chat.kind !== "agent")
    throw new ValidationError("Agent timelines require an agent chat or thread");
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ValidationError("limit must be between 1 and 100");
  const cursor = input.before || input.cursor ? parseCursor(input.before ?? input.cursor ?? "") : null;
  const collected: { key: Cursor; message: TimelineMsg }[] = [];
  let scanCursor = cursor;
  let root: TimelineMsg | null = null;
  const batchSize = Math.max(limit + 1, 50);
  const sessions = (
    await pool.query<{ id: string; provider: string; model: string | null }>(
      "SELECT id,provider,requested_model AS model FROM agent_sessions WHERE task_id=$1",
      [chatId],
    )
  ).rows;
  const answered = (
    await pool.query<{ id: string; name: string }>(
      `SELECT q.id,u.name FROM pending_agent_questions q JOIN users u ON u.id=q.answered_by WHERE q.task_id=$1 AND q.status='answered'`,
      [chatId],
    )
  ).rows;
  while (collected.length <= limit) {
    const keys = (
      await pool.query<Cursor>(
        `WITH entries AS (
      SELECT created_at,'chat'::text AS origin,id FROM chat_messages WHERE task_id=$1 AND ($2::uuid IS NULL OR id<>$2)
      UNION ALL SELECT m.created_at,'agent'::text AS origin,m.id FROM agent_messages m JOIN agent_sessions s ON s.id=m.session_id WHERE s.task_id=$1
        AND m.subagent_id IS NULL AND m.message_type=ANY($7::text[])
        AND (m.message_type='boot_note' OR m.content->>'type'=m.message_type)
        AND NOT (${projectChatDeliveryInputSql("m")})
    ) SELECT created_at::text,origin,id FROM entries
      WHERE $3::timestamptz IS NULL OR (created_at,origin COLLATE "C",id)<($3::timestamptz,$4::text COLLATE "C",$5::uuid)
      ORDER BY entries.created_at DESC,origin COLLATE "C" DESC,id DESC LIMIT $6`,
        [
          chatId,
          chat.root_message_id,
          scanCursor?.created_at ?? null,
          scanCursor?.origin ?? null,
          scanCursor?.id ?? null,
          batchSize,
          [
            "message",
            "boot_note",
            "lifecycle",
            "agent_question",
            "agent_answer",
            "file_write",
            "compact_boundary",
            "model_fallback",
            "error",
            "tool_use",
            "tool_result",
            "thinking",
            "sub_agent",
          ],
        ],
      )
    ).rows;
    if (!keys.length) break;
    const agentIds = keys.filter((key) => key.origin === "agent").map((key) => key.id);
    const chatIds = keys.filter((key) => key.origin === "chat").map((key) => key.id);
    if (chat.root_message_id && !root) chatIds.push(chat.root_message_id);
    const mapped = new Map<string, TimelineMsg>();
    if (agentIds.length) {
      const page = await loadTaskConversationRows(pool, {
        taskId: chatId,
        limit: agentIds.length,
        messageIds: agentIds,
      });
      for (const row of page.rows) {
        const session = sessions.find((item) => item.id === row.sessionId);
        const message = mapAgentTimelineMessage(row, {
          chatId,
          provider: session?.provider ?? "",
          model: session?.model,
        });
        if (message) {
          const display = message.agent_display;
          if (display?.type === "question") {
            const actor = answered.find((q) => q.id === display.question_id);
            if (actor) message.answered_by_name = actor.name;
          }
          mapped.set(message.key, message);
        }
      }
    }
    if (chatIds.length) {
      const rows = await pool.query<ChatRow>(
        `SELECT m.*,u.name AS author_name,u.avatar_url,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('user_id',mu.id,'name',COALESCE(mu.name,'Former member')) ORDER BY mu.id) FROM users mu WHERE mu.id=ANY(m.mentioned_user_ids)),'[]'::jsonb) AS mentions,
      ${chatMessageAttachmentsSql(null)} AS attachments,${replyQuoteSql} AS reply_to
      FROM chat_messages m LEFT JOIN users u ON u.id=m.author_user_id WHERE m.id=ANY($1::uuid[])`,
        [chatIds],
      );
      for (const row of rows.rows) {
        const message = mapPersonTimelineMessage(row);
        mapped.set(message.key, message);
      }
    }
    if (chat.root_message_id && !root) root = mapped.get(`chat:${chat.root_message_id}`) ?? null;
    for (const key of keys) {
      const message = mapped.get(`${key.origin}:${key.id}`);
      if (message) collected.push({ key, message });
    }
    if (keys.length < batchSize) break;
    scanCursor = keys.at(-1) ?? null;
  }
  const retained = collected.slice(0, limit);
  const last = retained.at(-1)?.key;
  // An empty timeline still pins its root; the entries loop has no batch to load it with.
  if (!root && chat.root_message_id) {
    const rows = await pool.query<ChatRow>(
      `SELECT m.*,u.name AS author_name,u.avatar_url,COALESCE((SELECT jsonb_agg(jsonb_build_object('user_id',mu.id,'name',COALESCE(mu.name,'Former member')) ORDER BY mu.id) FROM users mu WHERE mu.id=ANY(m.mentioned_user_ids)),'[]'::jsonb) AS mentions,${chatMessageAttachmentsSql(null)} AS attachments,${replyQuoteSql} AS reply_to FROM chat_messages m LEFT JOIN users u ON u.id=m.author_user_id WHERE m.id=$1`,
      [chat.root_message_id],
    );
    if (rows.rows[0]) root = mapPersonTimelineMessage(rows.rows[0]);
  }
  return {
    root,
    items: retained.toReversed().map((entry) => entry.message),
    next_cursor: collected.length > limit && last ? Buffer.from(JSON.stringify(last)).toString("base64url") : null,
  };
}
