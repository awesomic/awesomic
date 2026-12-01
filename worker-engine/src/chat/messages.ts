import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { releasePrivateChatFilesOfDeletedMessage } from "@/project-files/private-chat-file-retention.ts";
import {
  type ChatAccessSeed,
  type ChatDenialCode,
  chatSendDenialSql,
  chatVisibleToUserSql,
  projectVisibleToChatUserSql,
} from "@/projects/chat-access.ts";
import { ConflictError, NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { Msg, SystemEvent } from "@/shared/types/chat-v1.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { GROUP_PROJECT_EVENTS } from "./group-project.ts";
import {
  assertChatMessageAttachmentsAllowed,
  CHAT_MESSAGE_ATTACHMENTS_KEY,
  chatMessageAttachmentsMetadata,
  chatMessageAttachmentsSql,
  parseChatMessageAttachments,
  privateChatFileSql,
  storedChatMessageAttachmentIds,
} from "./message-attachments.ts";

const log = createLogger("chat-messages");
type Database = Pick<PgPool, "query">;
export type MessageEffects = {
  onMessage?: (input: {
    chatId: string;
    message: Msg;
    mentionedUserIds: string[];
    actorUserId: string;
  }) => Promise<void> | void;
};
export interface ChatMessageRecord {
  id: string;
  task_id: string;
  kind: string;
  author_user_id: string | null;
  body: string;
  metadata: SystemEvent | Record<string, unknown>;
  mentioned_user_ids: string[];
  created_at: Date | string;
  edited_at: Date | string | null;
  deleted_at: Date | string | null;
  author_name: string | null;
  system_user_name?: string | null;
  system_actor_name?: string | null;
  avatar_url: string | null;
  mentions: Msg["mentions"];
  thread_id: string | null;
  thread_run?: import("@/shared/types/chat-v1.ts").RunSummary | null;
  thread_created_by?: string | null;
  attachments?: NonNullable<Msg["attachments"]>;
  reply_to_message_id?: string | null;
  reply_to?: { author_name: string | null; body: string; deleted: boolean; edited_at: string | null } | null;
  pinned_at?: Date | string | null;
  pinned_by?: string | null;
  pinned_by_name?: string | null;
}
/** Characters of the original shown in a reply's quote. */
export const REPLY_EXCERPT_LENGTH = 140;
/** The quoted original of message `m`, read for `mapReplyQuote`; only a message of `m`'s own chat qualifies. */
export const replyQuoteSql = `(SELECT jsonb_build_object('author_name',ru.name,'body',left(btrim(regexp_replace(o.body,'\\s+',' ','g')),${REPLY_EXCERPT_LENGTH + 1}),'deleted',o.deleted_at IS NOT NULL,'edited_at',o.edited_at)
    FROM chat_messages o LEFT JOIN users ru ON ru.id=o.author_user_id
    WHERE o.id=m.reply_to_message_id AND o.task_id=m.task_id)`;
/** The message row a reader gets; `viewerParam` binds the reader, whose project access hides files. */
const messageSelect = (viewerParam: string) => {
  // A thread runs inside a project; a reader who cannot see that project gets no link or run card.
  const threadReadable = `child.project_id IS NOT NULL AND ${projectVisibleToChatUserSql("child.project_id", viewerParam)}`;
  return `SELECT m.*, u.name AS author_name, u.avatar_url,
  (SELECT su.name FROM users su WHERE su.id=CASE WHEN m.metadata->>'user_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (m.metadata->>'user_id')::uuid END) AS system_user_name,
  (SELECT sa.name FROM users sa WHERE sa.id=CASE WHEN COALESCE(m.metadata->>'invited_by',m.metadata->>'by') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN COALESCE(m.metadata->>'invited_by',m.metadata->>'by')::uuid END) AS system_actor_name,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('user_id',mu.id,'name',COALESCE(mu.name,'Former member')) ORDER BY mu.id)
    FROM users mu WHERE mu.id=ANY(m.mentioned_user_ids)), '[]'::jsonb) AS mentions,
  (SELECT child.id FROM tasks child WHERE child.parent_task_id=m.task_id AND child.root_message_id=m.id AND ${threadReadable} LIMIT 1) AS thread_id,
  (SELECT jsonb_build_object('task_id',r.task_id,'status',r.status,'cause',r.cause,'steps',r.steps,'agent',jsonb_build_object('provider',r.agent_provider,'model',COALESCE(r.agent_model,r.agent_provider)),'pending_questions',cardinality(r.pending_question_ids),'turn_author_id',r.turn_author_id,'for_you',false,'started_at',COALESCE(r.started_at,child.created_at),'settled_at',r.settled_at,'rev',r.rev) FROM tasks child JOIN chat_run_summaries r ON r.task_id=child.id WHERE child.parent_task_id=m.task_id AND child.root_message_id=m.id AND ${threadReadable} LIMIT 1) AS thread_run,
  (SELECT child.created_by FROM tasks child WHERE child.parent_task_id=m.task_id AND child.root_message_id=m.id AND ${threadReadable} LIMIT 1) AS thread_created_by,
  ${chatMessageAttachmentsSql(viewerParam)} AS attachments,
  ${replyQuoteSql} AS reply_to,
  (SELECT pu.name FROM users pu WHERE pu.id=m.pinned_by) AS pinned_by_name
  FROM chat_messages m LEFT JOIN users u ON u.id=m.author_user_id`;
};
const iso = (value: Date | string) => new Date(value).toISOString();
/** One line of plain text: whitespace collapsed, at most REPLY_EXCERPT_LENGTH characters including the ellipsis. */
function replyExcerpt(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  if (chars.length <= REPLY_EXCERPT_LENGTH) return flat;
  return `${chars
    .slice(0, REPLY_EXCERPT_LENGTH - 1)
    .join("")
    .trimEnd()}…`;
}
export function mapReplyQuote(row: Pick<ChatMessageRecord, "reply_to_message_id" | "reply_to">): Msg["reply_to"] {
  if (!row.reply_to_message_id) return undefined;
  const original = row.reply_to;
  // A missing row reads as deleted: the original's chat is the reply's chat, so only a
  // whole-chat delete removes it, and then the reply goes with it.
  if (!original || original.deleted)
    return {
      id: row.reply_to_message_id,
      author_name: original?.author_name ?? null,
      excerpt: "",
      deleted: true,
      edited_at: null,
    };
  return {
    id: row.reply_to_message_id,
    author_name: original.author_name ?? "Former member",
    excerpt: replyExcerpt(original.body),
    deleted: false,
    edited_at: original.edited_at ? iso(original.edited_at) : null,
  };
}
export function mapChatMessage(row: ChatMessageRecord, userId?: string): Msg {
  const deleted = row.deleted_at !== null;
  const metadata = row.metadata as Record<string, unknown>;
  const system =
    row.kind === "system"
      ? ({
          ...metadata,
          user_ids: Array.isArray(metadata.user_ids)
            ? metadata.user_ids
            : typeof metadata.user_id === "string"
              ? [metadata.user_id]
              : [],
        } as SystemEvent)
      : undefined;
  const systemBody =
    metadata.event === "created"
      ? `${row.system_actor_name ?? "A member"} created this group`
      : metadata.event === "joined"
        ? `${row.system_user_name ?? "A member"} joined${row.system_actor_name ? ` · invited by ${row.system_actor_name}` : ""}`
        : metadata.event === "left"
          ? `${row.system_user_name ?? "A member"} left`
          : metadata.event === GROUP_PROJECT_EVENTS.Connected
            ? `${row.system_actor_name ?? "A member"} connected the project ${typeof metadata.project_name === "string" ? metadata.project_name : ""}`.trimEnd()
            : metadata.event === GROUP_PROJECT_EVENTS.Disconnected
              ? `${row.system_actor_name ?? "A member"} disconnected the project`
              : row.body;
  return {
    id: row.id,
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
    body: deleted ? "" : row.kind === "system" ? systemBody : row.body,
    mentions: deleted ? [] : row.mentions,
    created_at: iso(row.created_at),
    edited_at: row.edited_at ? iso(row.edited_at) : null,
    deleted,
    ...(row.kind === "system" ? { system: system as SystemEvent } : {}),
    ...(!deleted && row.attachments?.length ? { attachments: row.attachments } : {}),
    ...(!deleted && row.reply_to_message_id ? { reply_to: mapReplyQuote(row) } : {}),
    ...(!deleted && row.pinned_at
      ? {
          pin: {
            by_user_id: row.pinned_by ?? null,
            by_name: row.pinned_by_name ?? "Former member",
            at: iso(row.pinned_at),
          },
          // The previous release's UI reads only `pinned`; keep it during the rollout, drop it after 450.
          pinned: { at: iso(row.pinned_at), by_id: row.pinned_by ?? null, by_name: row.pinned_by_name ?? null },
        }
      : {}),
    ...(row.thread_id
      ? {
          thread: {
            id: row.thread_id,
            run: row.thread_run
              ? {
                  ...row.thread_run,
                  for_you:
                    row.thread_run.status === "needs_input" &&
                    (row.thread_run.turn_author_id === userId || row.thread_created_by === userId),
                }
              : null,
          },
        }
      : {}),
  };
}
export async function loadChatForPerson(
  pool: Database,
  ctx: AuthContext,
  chatId: string,
  intent: "read" | "send" = "read",
): Promise<ChatAccessSeed> {
  if (!isValidUUID(chatId)) throw new ValidationError("chat id must be a UUID");
  const chat = (
    await pool.query<ChatAccessSeed>(
      `SELECT id,kind,project_id AS "projectId",team_id AS "teamId",created_by AS "createdBy",parent_task_id AS "parentTaskId" FROM tasks WHERE id=$1 AND archived_at IS NULL`,
      [chatId],
    )
  ).rows[0];
  if (!chat) throw new NotFoundError("chat", chatId);
  const permission = (
    await pool.query<{ denial: ChatDenialCode | null }>(
      `SELECT ${intent === "send" ? chatSendDenialSql("t", "$2", chat.kind) : `CASE WHEN ${chatVisibleToUserSql("t", "$2", chat.kind)} THEN NULL ELSE 'NOT_A_MEMBER' END`} AS denial FROM tasks t WHERE t.id=$1 AND t.archived_at IS NULL`,
      [chatId, ctx.userId],
    )
  ).rows[0];
  if (!permission) throw new NotFoundError("chat", chatId);
  if (permission.denial)
    throw new WorkerError(
      intent === "send" ? "You cannot send in this chat" : "You are not a member of this chat",
      permission.denial,
      403,
    );
  return chat;
}
function messageBody(body: string, allowEmpty = false): string {
  if (typeof body !== "string" || (!allowEmpty && !body.trim()) || [...body].length > 50000)
    throw new ValidationError("body must contain 1–50000 characters");
  return body;
}
type ReplayRow = Pick<ChatMessageRecord, "task_id" | "author_user_id" | "kind" | "metadata" | "reply_to_message_id">;
/** A replay must carry the same author, chat, reply target and attachment ids as the message it repeats. */
function isSameMessageReplay(
  row: ReplayRow | undefined,
  chatId: string,
  userId: string,
  fileIds: string[],
  replyTo: string | null,
): boolean {
  if (!row || row.task_id !== chatId || row.author_user_id !== userId || row.kind !== "message") return false;
  if ((row.reply_to_message_id ?? null) !== replyTo) return false;
  const stored = storedChatMessageAttachmentIds(row.metadata);
  return stored.length === fileIds.length && stored.every((id, index) => id === fileIds[index]);
}
/** The wire field: absent/null for a plain message, else a UUID other than the message's own id. */
function parseReplyTarget(raw: unknown, messageId: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !isValidUUID(raw)) throw new ValidationError("reply_to_message_id must be a UUID");
  const id = raw.toLowerCase();
  if (id === messageId.toLowerCase()) throw new ValidationError("a message cannot reply to itself");
  return id;
}
/** A reply may quote only a live person message of the same chat. */
async function assertReplyTarget(pool: Database, chatId: string, messageId: string): Promise<void> {
  const target = await pool.query(
    "SELECT 1 FROM chat_messages WHERE id=$1 AND task_id=$2 AND kind='message' AND deleted_at IS NULL",
    [messageId, chatId],
  );
  if (!target.rows[0]) throw new WorkerError("You can only reply to a message in this chat", "INVALID_REPLY", 422);
}
async function readMessage(
  pool: Database,
  messageId: string,
  viewerId: string,
): Promise<ChatMessageRecord | undefined> {
  return (await pool.query<ChatMessageRecord>(`${messageSelect("$2")} WHERE m.id=$1`, [messageId, viewerId])).rows[0];
}
export async function sendChatMessage(
  pool: PgPool,
  ctx: AuthContext,
  chatId: string,
  input: {
    id: string;
    body: string;
    mentioned_user_ids?: string[];
    attachments?: unknown;
    reply_to_message_id?: unknown;
  },
  effects: MessageEffects = {},
): Promise<{ message: Msg; created: boolean }> {
  if (!isValidUUID(input.id)) throw new ValidationError("message id must be a UUID");
  const fileIds = parseChatMessageAttachments(input.attachments);
  // A files-only message is allowed; text is still required to start an agent turn.
  const body = messageBody(input.body, fileIds.length > 0);
  if (
    input.mentioned_user_ids !== undefined &&
    (!Array.isArray(input.mentioned_user_ids) ||
      input.mentioned_user_ids.some((id) => typeof id !== "string" || !isValidUUID(id)))
  )
    throw new ValidationError("mentioned_user_ids must contain UUIDs");
  const mentioned = [...new Set(input.mentioned_user_ids ?? [])];
  const replyTo = parseReplyTarget(input.reply_to_message_id, input.id);
  if (mentioned.length > 20) throw new ValidationError("at most 20 people may be mentioned");
  const client = await pool.connect();
  let result: { message: Msg; created: boolean };
  try {
    const chat = await loadChatForPerson(client, ctx, chatId, "send");
    if (chat.kind === "agent") throw new ValidationError("Use the agent message endpoint for agent chats");
    let created = false;
    let insertedMessage: ChatMessageRecord | undefined;
    // With no mentions or files the unique INSERT is the idempotency check; only a replay
    // needs the winner lookup. A replay answers before attachment checks, so a file
    // deleted after the first send cannot turn a retry of that send into a 422.
    const existing =
      mentioned.length || fileIds.length || replyTo
        ? (
            await client.query<ReplayRow>(
              "SELECT task_id,author_user_id,kind,metadata,reply_to_message_id FROM chat_messages WHERE id=$1",
              [input.id],
            )
          ).rows[0]
        : undefined;
    if (existing) {
      if (!isSameMessageReplay(existing, chatId, ctx.userId, fileIds, replyTo))
        throw new ConflictError("message id is already in use");
    } else {
      const attachmentProjectId = await assertChatMessageAttachmentsAllowed(client, ctx, chat, fileIds);
      if (replyTo) await assertReplyTarget(client, chatId, replyTo);
      if (mentioned.length) {
        const visible = chatVisibleToUserSql("chat", "$3").replaceAll("$3", "candidate.id");
        const candidates = await client.query<{ id: string }>(
          `SELECT candidate.id FROM users candidate JOIN tasks chat ON chat.id=$1
            WHERE candidate.id=ANY($2::uuid[]) AND ${visible}`,
          [chatId, mentioned],
        );
        const valid = new Set(candidates.rows.map((candidate) => candidate.id));
        if (mentioned.some((id) => !valid.has(id)))
          throw new WorkerError("Mentioned people must be members of this chat", "INVALID_MENTION", 422);
      }
      // A DM's files are share-locked with the insert: the unsent-file sweep cannot claim one
      // mid-send, and a file it already claimed fails the count, so the message is not written.
      const lockedFileIds = chat.kind === "dm" ? fileIds : [];
      const inserted = await client.query<ChatMessageRecord>(
        `WITH attached AS (
          SELECT pf.id FROM project_files pf
           WHERE pf.id=ANY($8::uuid[]) AND ${privateChatFileSql("pf", "$2")} FOR KEY SHARE
        ), inserted AS (
          INSERT INTO chat_messages(id,task_id,author_user_id,body,mentioned_user_ids,metadata,reply_to_message_id)
          SELECT $1,$2,$3,$4,$5::uuid[],$6::jsonb,$7::uuid FROM tasks chat
          WHERE chat.id=$2 AND chat.archived_at IS NULL AND ${chatSendDenialSql("chat", "$3", chat.kind)} IS NULL
            AND (SELECT count(*) FROM attached)=cardinality($8::uuid[])
            AND ($7::uuid IS NULL OR EXISTS(SELECT 1 FROM chat_messages target WHERE target.id=$7 AND target.task_id=$2
              AND target.kind='message' AND target.deleted_at IS NULL FOR SHARE))
          ON CONFLICT(id) DO NOTHING RETURNING *
        ), receipt AS (
          INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at)
          SELECT $3,$2,created_at,GREATEST(clock_timestamp(),created_at) FROM inserted
          ON CONFLICT(user_id,task_id) DO UPDATE SET
            last_read_activity_at=GREATEST(chat_read_receipts.last_read_activity_at,EXCLUDED.last_read_activity_at),
            viewed_at=GREATEST(chat_read_receipts.viewed_at,EXCLUDED.viewed_at)
        ) ${messageSelect("$3").replace("FROM chat_messages m", "FROM inserted m")}`,
        [
          input.id,
          chatId,
          ctx.userId,
          body,
          mentioned,
          JSON.stringify(chatMessageAttachmentsMetadata(fileIds, attachmentProjectId)),
          replyTo,
          lockedFileIds,
        ],
      );
      created = inserted.rowCount === 1;
      insertedMessage = inserted.rows[0];
      if (!created) {
        // The INSERT may have lost permission since preflight. Re-run the canonical
        // denial before interpreting an empty result as an idempotent replay/conflict.
        await loadChatForPerson(client, ctx, chatId, "send");
        const winner = (
          await client.query<ReplayRow>(
            "SELECT task_id,author_user_id,kind,metadata,reply_to_message_id FROM chat_messages WHERE id=$1",
            [input.id],
          )
        ).rows[0];
        // No row with this id: the INSERT refused an original deleted since the preflight
        // (it rechecks it under a row lock), or a DM file the unsent-file sweep claimed since.
        // A replay keeps its answer even if the original is gone.
        if (!winner && replyTo) await assertReplyTarget(client, chatId, replyTo);
        if (!winner && lockedFileIds.length) await assertChatMessageAttachmentsAllowed(client, ctx, chat, fileIds);
        if (!isSameMessageReplay(winner, chatId, ctx.userId, fileIds, replyTo))
          throw new ConflictError("message id is already in use");
      }
    }
    // The message/receipt CTE is one implicit transaction: both commit before
    // the result is returned, without holding the task-row lock over a network round trip.
    const row = insertedMessage ?? (await readMessage(client, input.id, ctx.userId));
    if (!row) throw new NotFoundError("message", input.id);
    result = { message: mapChatMessage(row, ctx.userId), created };
  } finally {
    client.release();
  }
  if (result.created) {
    void Promise.resolve()
      .then(() =>
        effects.onMessage?.({
          chatId,
          message: result.message,
          mentionedUserIds: mentioned,
          actorUserId: ctx.userId,
        }),
      )
      .catch((error) =>
        log.warn("chat message notification failed", {
          chat_id: chatId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }
  return result;
}
export async function listChatMessages(
  pool: Database,
  ctx: AuthContext,
  chatId: string,
  input: { before?: string; limit?: number } = {},
): Promise<{ messages: Msg[]; next_cursor: string | null }> {
  await loadChatForPerson(pool, ctx, chatId);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ValidationError("limit must be between 1 and 100");
  const params: unknown[] = [chatId];
  let before = "";
  if (input.before) {
    const split = input.before.lastIndexOf(",");
    const date = input.before.slice(0, split),
      id = input.before.slice(split + 1);
    if (split < 0 || !isValidUUID(id) || !Number.isFinite(Date.parse(date)))
      throw new ValidationError("invalid message cursor");
    params.push(date, id);
    before = "AND (m.created_at,m.id)<($2::timestamptz,$3::uuid)";
  }
  params.push(ctx.userId, limit + 1);
  const rows = (
    await pool.query<ChatMessageRecord>(
      `${messageSelect(`$${params.length - 1}`)} WHERE m.task_id=$1 ${before} ORDER BY m.created_at DESC,m.id DESC LIMIT $${params.length}`,
      params,
    )
  ).rows;
  const messages = rows.slice(0, limit).map((row) => mapChatMessage(row, ctx.userId)),
    last = messages.at(-1);
  return { messages, next_cursor: rows.length > limit && last ? `${last.created_at},${last.id}` : null };
}
export async function editChatMessage(
  pool: Database,
  ctx: AuthContext,
  chatId: string,
  messageId: string,
  body: string,
): Promise<Msg> {
  if (!isValidUUID(messageId)) throw new ValidationError("message id must be a UUID");
  await loadChatForPerson(pool, ctx, chatId, "send");
  const current = (
    await pool.query<{ metadata: unknown }>(
      "SELECT metadata FROM chat_messages WHERE id=$1 AND task_id=$2 AND author_user_id=$3 AND kind='message' AND deleted_at IS NULL",
      [messageId, chatId, ctx.userId],
    )
  ).rows[0];
  if (!current) throw new NotFoundError("message", messageId);
  // As on send: a message carrying files may have no text.
  messageBody(body, storedChatMessageAttachmentIds(current.metadata).length > 0);
  const changed = await pool.query(
    `UPDATE chat_messages SET body=$4,edited_at=NOW() WHERE id=$1 AND task_id=$2 AND author_user_id=$3 AND kind='message' AND deleted_at IS NULL RETURNING id`,
    [messageId, chatId, ctx.userId, body],
  );
  if (!changed.rows[0]) throw new NotFoundError("message", messageId);
  const row = await readMessage(pool, messageId, ctx.userId);
  if (!row) throw new NotFoundError("message", messageId);
  return mapChatMessage(row, ctx.userId);
}
export async function deleteChatMessage(
  pool: PgPool,
  ctx: AuthContext,
  chatId: string,
  messageId: string,
): Promise<void> {
  if (!isValidUUID(messageId)) throw new ValidationError("message id must be a UUID");
  const chat = await loadChatForPerson(pool, ctx, chatId);
  // The old row's files come back from the same statement that strips them.
  const changed = await pool.query<{ metadata: unknown }>(
    `UPDATE chat_messages m SET deleted_at=COALESCE(m.deleted_at,NOW()),body='',mentioned_user_ids='{}',pinned_at=NULL,pinned_by=NULL,metadata=m.metadata-'${CHAT_MESSAGE_ATTACHMENTS_KEY}'-'${LEGACY_PIN_KEY}'
       FROM (SELECT id, metadata FROM chat_messages WHERE id=$1 FOR UPDATE) old
      WHERE m.id=old.id AND m.task_id=$2 AND m.kind='message' AND (m.author_user_id=$3 OR ($5::boolean AND EXISTS(SELECT 1 FROM task_members owner_member WHERE owner_member.task_id=$4 AND owner_member.user_id=$3 AND owner_member.role='owner' AND owner_member.left_at IS NULL)))
      RETURNING old.metadata`,
    [messageId, chatId, ctx.userId, chat.parentTaskId ?? chatId, chat.kind === "group_chat" || chat.kind === "thread"],
  );
  const deleted = changed.rows[0];
  if (!deleted) throw new NotFoundError("message", messageId);
  if (chat.kind !== "dm") return;
  // Best effort: the message is already gone. If this fails, the files simply stay as they were.
  try {
    await releasePrivateChatFilesOfDeletedMessage(pool, chatId, storedChatMessageAttachmentIds(deleted.metadata));
  } catch (error) {
    log.warn("releasing a deleted DM message's files failed", { chatId, messageId, error: String(error) });
  }
}
/**
 * The pin as the previous release stored it (`metadata.pinned = {by, at}`), still written beside the
 * columns for one release so a worker of that release, draining or rolled back to, reads the same
 * pins (DEPLOY.md: migrations stay additive for one release). That worker's own pins and unpins
 * reach the columns through migration 450's sync trigger. Readers use only the columns; drop these
 * writes and the trigger in the release after migration 450.
 */
const LEGACY_PIN_KEY = "pinned";
/** Most pins a chat's pinned list returns, newest pin first. */
export const CHAT_PINS_LIMIT = 100;
/**
 * Pin or unpin a live person message. Any member who can send in the chat may do either;
 * pinning an already pinned message keeps its first pinner and time.
 */
export async function setChatMessagePin(
  pool: Database,
  ctx: AuthContext,
  chatId: string,
  messageId: string,
  pinned: boolean,
): Promise<Msg> {
  if (!isValidUUID(messageId)) throw new ValidationError("message id must be a UUID");
  const chat = await loadChatForPerson(pool, ctx, chatId, "send");
  // The UPDATE rechecks the send permission itself, so access lost after the preflight
  // cannot pin or unpin.
  const changed = await pool.query(
    `UPDATE chat_messages SET
       pinned_at=CASE WHEN $4::boolean THEN COALESCE(pinned_at,NOW()) ELSE NULL END,
       pinned_by=CASE WHEN $4::boolean THEN CASE WHEN pinned_at IS NULL THEN $3::uuid ELSE pinned_by END ELSE NULL END,
       metadata=CASE WHEN NOT $4::boolean THEN metadata-'${LEGACY_PIN_KEY}'
         WHEN pinned_at IS NULL THEN metadata||jsonb_build_object('${LEGACY_PIN_KEY}',jsonb_build_object('by',$3::text,'at',to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         ELSE metadata END
     WHERE id=$1 AND task_id=$2 AND kind='message' AND deleted_at IS NULL
       AND EXISTS(SELECT 1 FROM tasks chat WHERE chat.id=$2 AND chat.archived_at IS NULL AND ${chatSendDenialSql("chat", "$3", chat.kind)} IS NULL)
     RETURNING id`,
    [messageId, chatId, ctx.userId, pinned],
  );
  if (!changed.rows[0]) {
    // Tell lost access (403) apart from a missing message (404).
    await loadChatForPerson(pool, ctx, chatId, "send");
    throw new NotFoundError("message", messageId);
  }
  const row = await readMessage(pool, messageId, ctx.userId);
  if (!row) throw new NotFoundError("message", messageId);
  return mapChatMessage(row, ctx.userId);
}
/**
 * The chat's pinned messages, newest pin first, so older pins show before their page loads.
 * `complete` is false when more than CHAT_PINS_LIMIT are pinned: a message missing from the
 * list may then still be pinned, and readers keep the state its own row carries.
 */
export async function listChatPins(
  pool: Database,
  ctx: AuthContext,
  chatId: string,
): Promise<{ messages: Msg[]; complete: boolean }> {
  await loadChatForPerson(pool, ctx, chatId);
  const rows = (
    await pool.query<ChatMessageRecord>(
      `${messageSelect("$3")} WHERE m.task_id=$1 AND m.pinned_at IS NOT NULL AND m.deleted_at IS NULL ORDER BY m.pinned_at DESC,m.id DESC LIMIT $2`,
      [chatId, CHAT_PINS_LIMIT + 1, ctx.userId],
    )
  ).rows;
  return {
    messages: rows.slice(0, CHAT_PINS_LIMIT).map((row) => mapChatMessage(row, ctx.userId)),
    complete: rows.length <= CHAT_PINS_LIMIT,
  };
}
