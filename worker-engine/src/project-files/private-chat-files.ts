import type { PgPool } from "@/db/pool.ts";
import { chatSendDenialSql } from "@/projects/chat-access.ts";
import { NotFoundError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

type Database = Pick<PgPool, "query">;

/**
 * `project_files.upload_status` of a file attached in a direct message (migration 438). Every
 * project reader admits only `active` (or a staged `pending` chat attachment), so this status
 * alone keeps the row out of Files, search, agent seeds, sync and publish.
 */
export const PRIVATE_CHAT_FILE_STATUS = "private";

/**
 * The stored `name` of a DM file: a fresh random key plus the original extension. Project file
 * names are unique per folder, so a DM file stored under its own name could block a project
 * upload or an agent's write of that name, and reveal that it exists. The key is not the file id
 * and is never shown, so nobody can upload a name that collides with it to learn the file exists.
 */
export function privateChatStoredFileName(storageKey: string, name: string): string {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot).toLowerCase() : "";
  return /^\.[a-z0-9]{1,16}$/.test(extension) ? `${storageKey}${extension}` : storageKey;
}

/** The name people see for a `project_files` row (`alias` is trusted): a DM file's original name. */
export function privateChatFileNameSql(alias: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error("Invalid project_files SQL alias");
  return `CASE WHEN ${alias}.private_chat_id IS NULL THEN ${alias}.name ELSE COALESCE(${alias}.private_chat_file_name, ${alias}.name) END`;
}

export interface PrivateChatFileAccess {
  projectId: string;
  projectTeamId: string;
  chatId: string;
  /** Whether the caller is an active member of the DM the file belongs to. */
  member: boolean;
}

/**
 * Null when `fileId` is not a DM file (the ordinary project rules apply). Otherwise the DM
 * it belongs to and whether `userId` may read it: an active member of that DM, nobody else —
 * not a project editor, not a team owner, not a global admin.
 */
export async function privateChatFileAccess(
  pool: Database,
  fileId: string,
  userId: string | null,
): Promise<PrivateChatFileAccess | null> {
  if (!isValidUUID(fileId)) return null;
  const result = await pool.query<{ project_id: string; team_id: string; chat_id: string; member: boolean }>(
    `SELECT pf.project_id, p.team_id, pf.private_chat_id AS chat_id,
            EXISTS (
              SELECT 1 FROM task_members tm JOIN tasks dm ON dm.id = tm.task_id
               WHERE tm.task_id = pf.private_chat_id AND tm.user_id = $2::uuid AND tm.left_at IS NULL
                 AND dm.kind = 'dm'
            ) AS member
       FROM project_files pf JOIN projects p ON p.id = pf.project_id
      WHERE pf.id = $1 AND pf.private_chat_id IS NOT NULL AND pf.deleted_at IS NULL`,
    [fileId, userId && isValidUUID(userId) ? userId : null],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { projectId: row.project_id, projectTeamId: row.team_id, chatId: row.chat_id, member: row.member };
}

/**
 * Where a DM upload is stored: the inbox project of the DM's team. Only someone who may send
 * in the DM may upload into it — the people-send rule, so a member removed from the team
 * stops uploading when they stop sending; everyone else gets the same 404 as a missing chat.
 */
export async function privateChatUploadTarget(
  pool: Database,
  chatId: string,
  userId: string,
): Promise<{ projectId: string; projectTeamId: string }> {
  const result = await pool.query<{ project_id: string; team_id: string }>(
    `SELECT p.id AS project_id, p.team_id
       FROM tasks dm
       JOIN task_members tm ON tm.task_id = dm.id AND tm.user_id = $2 AND tm.left_at IS NULL
       JOIN projects p ON p.team_id = dm.team_id AND p.kind = 'inbox' AND p.status = 'active'
      WHERE dm.id = $1 AND dm.kind = 'dm' AND dm.archived_at IS NULL
        AND ${chatSendDenialSql("dm", "$2", "dm")} IS NULL`,
    [chatId, userId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("chat", chatId);
  return { projectId: row.project_id, projectTeamId: row.team_id };
}
