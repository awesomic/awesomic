import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { PRIVATE_CHAT_FILE_STATUS, privateChatFileNameSql } from "@/project-files/private-chat-files.ts";
import {
  type ChatAccessSeed,
  canEditChat,
  liveGroupProjectId,
  projectVisibleToChatUserSql,
} from "@/projects/chat-access.ts";
import { ValidationError, WorkerError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

type Database = Pick<PgPool, "query">;

const MAX_CHAT_MESSAGE_ATTACHMENTS = 40;
/** `chat_messages.metadata` key holding `[{ file_id }]`; names are never stored, only resolved at read time. */
export const CHAT_MESSAGE_ATTACHMENTS_KEY = "attachments";

/** Parse the wire field once: `[{ file_id }]`, UUIDs, at most 40, duplicates collapsed in order. */
export function parseChatMessageAttachments(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ValidationError("attachments must be a list");
  const ids: string[] = [];
  for (const item of raw) {
    const fileId =
      item && typeof item === "object" && "file_id" in item ? (item as { file_id: unknown }).file_id : undefined;
    if (typeof fileId !== "string" || !isValidUUID(fileId))
      throw new ValidationError("attachments must contain file_id UUIDs");
    const id = fileId.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_CHAT_MESSAGE_ATTACHMENTS)
    throw new ValidationError(`at most ${MAX_CHAT_MESSAGE_ATTACHMENTS} files may be attached`);
  return ids;
}

/** Stored attachment ids of a message's metadata, tolerant of rows written before the field existed. */
export function storedChatMessageAttachmentIds(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object") return [];
  const list = (metadata as Record<string, unknown>)[CHAT_MESSAGE_ATTACHMENTS_KEY];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) =>
    item && typeof item === "object" && typeof (item as { file_id?: unknown }).file_id === "string"
      ? [(item as { file_id: string }).file_id]
      : [],
  );
}

/** The projects a message's files were checked against when it was sent (older rows record none). */
export function storedChatMessageAttachmentProjectIds(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object") return [];
  const list = (metadata as Record<string, unknown>)[CHAT_MESSAGE_ATTACHMENTS_KEY];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) =>
    item && typeof item === "object" && typeof (item as { project_id?: unknown }).project_id === "string"
      ? [(item as { project_id: string }).project_id]
      : [],
  );
}

/**
 * Each item records the project its file was checked against when the message was sent, so a
 * group that later connects another project (or disconnects one) keeps showing its history.
 * A DM's private files record none: they resolve through the DM itself.
 */
export function chatMessageAttachmentsMetadata(
  fileIds: readonly string[],
  projectId: string | null,
): Record<string, unknown> {
  return fileIds.length
    ? {
        [CHAT_MESSAGE_ATTACHMENTS_KEY]: fileIds.map((file_id) =>
          projectId ? { file_id, project_id: projectId } : { file_id },
        ),
      }
    : {};
}

/** The one rule for a file a group message may carry, over a `project_files` alias: uploaded, active, not deleted. */
function attachableFileSql(alias: string): string {
  return `${alias}.deleted_at IS NULL AND ${alias}.upload_status='active' AND ${alias}.kind<>'link'`;
}

/**
 * The rule for a file a DM message may carry: uploaded privately into that very DM (`chat` is a
 * trusted SQL expression for the DM id) and not claimed by the unsent-file sweep. A project file
 * never rides on a DM, and a DM file never on any other chat, so neither side can be used to
 * reveal the other.
 */
export function privateChatFileSql(alias: string, chat: string): string {
  return `${alias}.deleted_at IS NULL AND ${alias}.upload_status='${PRIVATE_CHAT_FILE_STATUS}' AND ${alias}.private_chat_id=${chat} AND ${alias}.purge_started_at IS NULL`;
}

/**
 * The project a chat's files belong to: a group chat's connected project, or the project a
 * thread's run started in (kept when its group later connects another one). Null for every
 * other chat, and for a group without a project: neither carries files.
 */
export async function chatAttachmentProjectId(pool: Database, chat: ChatAccessSeed): Promise<string | null> {
  if (chat.kind === "group_chat") return liveGroupProjectId(pool, chat);
  if (chat.kind !== "thread" || !chat.parentTaskId) return null;
  const parent = await pool.query("SELECT 1 FROM tasks WHERE id=$1 AND kind='group_chat' AND archived_at IS NULL", [
    chat.parentTaskId,
  ]);
  return parent.rows.length ? chat.projectId : null;
}

/** The files among `fileIds` a message in `projectId`'s chats may carry, in no particular order. */
export async function attachableChatFiles(
  pool: Database,
  projectId: string,
  fileIds: readonly string[],
): Promise<{ id: string; mime_type: string | null }[]> {
  if (fileIds.length === 0) return [];
  const found = await pool.query<{ id: string; mime_type: string | null }>(
    `SELECT pf.id::text,pf.mime_type FROM project_files pf WHERE pf.id=ANY($1::uuid[]) AND pf.project_id=$2 AND ${attachableFileSql("pf")}`,
    [fileIds, projectId],
  );
  return found.rows;
}

/**
 * Files ride on group messages (and their threads) as active project files of the group's
 * project, from someone who can edit that project; on a DM message as files uploaded privately
 * into that DM. The DM sender's membership was checked when the chat was loaded to send.
 * Returns the project group files were checked against (null with no files, and for a DM),
 * which the message stores beside each file.
 */
export async function assertChatMessageAttachmentsAllowed(
  pool: Database,
  ctx: AuthContext,
  chat: ChatAccessSeed,
  fileIds: readonly string[],
): Promise<string | null> {
  if (fileIds.length === 0) return null;
  if (chat.kind === "dm") {
    const found = await pool.query<{ id: string }>(
      `SELECT pf.id::text FROM project_files pf WHERE pf.id=ANY($1::uuid[]) AND ${privateChatFileSql("pf", "$2::uuid")}`,
      [fileIds, chat.id],
    );
    const valid = new Set(found.rows.map((row) => row.id));
    if (fileIds.some((id) => !valid.has(id)))
      throw new WorkerError("Attached files must be uploaded in this conversation", "INVALID_ATTACHMENT", 422);
    return null;
  }
  const projectId = await chatAttachmentProjectId(pool, chat);
  if (!projectId)
    throw new WorkerError("Connect a project to attach files in this group", "ATTACHMENTS_NOT_ALLOWED", 422);
  if (!(await canEditChat(pool, chat, ctx)))
    throw new WorkerError("You need edit access to attach files", "VIEW_ONLY", 403);
  const valid = new Set((await attachableChatFiles(pool, projectId, fileIds)).map((row) => row.id));
  if (fileIds.some((id) => !valid.has(id)))
    throw new WorkerError("Attached files must be uploaded files of this project", "INVALID_ATTACHMENT", 422);
  return projectId;
}

/**
 * SQL for a message row's attachments (alias `m`), resolved from `project_files` at read time:
 * a DM's own private files, or for a group the project stored with each file when it was sent
 * (older rows: the chat's project) under the attach rule above. Order
 * follows metadata. A row without the key skips the joins.
 */
export function chatMessageAttachmentsSql(viewerParam: string | null): string {
  // A group outlives its projects and its members need not see them: files from a project the
  // reader cannot view are left out. Only a thread reader, who already passed the thread's
  // project gate, passes null. A DM's private files never belong to a project its members share,
  // so they skip this check: the DM rule alone decides.
  const readable = viewerParam ? `AND ${projectVisibleToChatUserSql("pf.project_id", viewerParam)}` : "";
  return `CASE WHEN m.metadata ? '${CHAT_MESSAGE_ATTACHMENTS_KEY}' THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',pf.id,'name',${privateChatFileNameSql("pf")},'mime_type',pf.mime_type,'size_bytes',pf.size_bytes) ORDER BY att.ord)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.metadata->'${CHAT_MESSAGE_ATTACHMENTS_KEY}')='array' THEN m.metadata->'${CHAT_MESSAGE_ATTACHMENTS_KEY}' ELSE '[]'::jsonb END) WITH ORDINALITY att(item,ord)
    JOIN tasks att_chat ON att_chat.id=m.task_id AND att_chat.kind IN ('group_chat','thread','dm')
    JOIN project_files pf ON pf.id::text=att.item->>'file_id'
      AND CASE WHEN att_chat.kind='dm' THEN ${privateChatFileSql("pf", "att_chat.id")}
        ELSE pf.project_id=COALESCE(CASE WHEN att.item->>'project_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (att.item->>'project_id')::uuid END, att_chat.project_id)
          AND ${attachableFileSql("pf")} ${readable} END
    WHERE m.deleted_at IS NULL), '[]'::jsonb) ELSE '[]'::jsonb END`;
}
