import { z } from "zod/v4";
import { serializeTaskConversationRow } from "@/agent/task-conversation-display.ts";
import {
  loadTaskConversationRows,
  orderKeyFromRow,
  type TaskConversationOrderKey,
  type TaskConversationRow,
} from "@/agent/task-conversation-query.ts";
import type { PgPool } from "@/db/pool.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { externalTalentChatScopeSql } from "@/projects/external-talent-access.ts";
import {
  CONNECT_PAGE_DEFAULT,
  CONNECT_PAGE_MAX,
  type ConnectPage,
  type GetChatInput,
  type ListChatsInput,
} from "../contracts.ts";
import type { ConnectCursor } from "../cursor.ts";
import {
  type ChatDto,
  type ChatMessageDto,
  type ChatRow,
  chatDto,
  chatMessageDto,
  UNTRUSTED_CONTENT_PREAMBLE,
} from "../dto.ts";
import { connectNotFound } from "../errors.ts";
import type { ExternalPrincipal } from "../principal.ts";
import { authorizeExternalProject, listAuthorizedProjectIds, loadExternalActor } from "./projects.ts";

const chatPositionSchema = z.object({ updated_at: z.string().datetime(), id: z.string().uuid() }).strict();
const MAX_CHAT_RAW_SCAN_PAGES = 4;
const messagePositionSchema = z
  .object({
    session_created_at: z.string().datetime(),
    session_id: z.string().uuid(),
    message_seq: z.string().regex(/^(0|[1-9]\d*)$/),
    message_id: z.string().uuid(),
  })
  .strict();

type AuthorizedChat = {
  createdBy: string | null;
  teamId: string | null;
  projectId: string;
  projectKind: string;
};

type CursorChatRow = ChatRow & { cursor_updated_at: string };

export class ChatsService {
  constructor(
    private readonly pool: PgPool,
    private readonly cursors: ConnectCursor,
    private readonly loadConversationRows: typeof loadTaskConversationRows = loadTaskConversationRows,
  ) {}

  async listChats(principal: ExternalPrincipal, input: ListChatsInput): Promise<ConnectPage<ChatDto>> {
    let projectIds: string[];
    if (input.project_id) {
      await authorizeExternalProject(this.pool, principal, input.project_id, { includeInbox: true });
      projectIds = [input.project_id];
    } else {
      projectIds = await listAuthorizedProjectIds(this.pool, principal, { includeInbox: true });
    }
    // With no project filter, the caller's own chats outside any project still list even
    // when no project is open to them (a member whose team group sees only their own work).
    if (projectIds.length === 0 && (input.project_id || !principal.teamId)) {
      return { items: [], next_cursor: null, has_more: false };
    }

    const limit = Math.min(input.limit ?? CONNECT_PAGE_DEFAULT, CONNECT_PAGE_MAX);
    const filters = { project_id: input.project_id ?? null };
    const position = input.cursor
      ? this.cursors.decode(
          input.cursor,
          { principal, tool: "list_chats", resource: input.project_id ?? null, filters },
          chatPositionSchema,
        )
      : undefined;
    const result = await this.pool.query<CursorChatRow>(
      `WITH candidate_tasks AS (
         (
           SELECT t.id, t.title, t.status, t.created_at, t.updated_at,
                  p.id AS project_id, p.name AS project_name
             FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
             JOIN projects p ON p.id = t.project_id
            WHERE t.project_id = ANY($1::uuid[])
              AND p.status = 'active'
              AND t.archived_at IS NULL
              AND (p.kind <> 'inbox' OR t.created_by = $2)
              AND ${externalTalentChatScopeSql("t", "$2::uuid")}
              AND ($3::timestamptz IS NULL OR (t.updated_at, t.id) < ($3::timestamptz, $4::uuid))
         )
         UNION ALL
         (
           SELECT t.id, t.title, t.status, t.created_at, t.updated_at,
                  p.id AS project_id, p.name AS project_name
             FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
             JOIN projects p
               ON p.team_id = t.team_id AND p.kind = 'inbox' AND p.status = 'active'
            WHERE ($6::boolean OR (array_length($1::uuid[], 1) = 1 AND ($1::uuid[])[1] = p.id))
              AND t.project_id IS NULL
              AND t.team_id = $7
              AND t.created_by = $2
              AND t.archived_at IS NULL
              AND ($3::timestamptz IS NULL OR (t.updated_at, t.id) < ($3::timestamptz, $4::uuid))
         )
         ORDER BY updated_at DESC, id DESC
         LIMIT $5
       )
       SELECT t.id::text,
              t.project_id::text,
              t.project_name,
              t.title,
              t.status,
              latest_run.id::text AS latest_run_id,
              latest_run.status AS latest_run_status,
              t.created_at,
              t.updated_at,
              to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at
         FROM candidate_tasks t
         LEFT JOIN LATERAL (
           SELECT message.id, session.status
             FROM agent_sessions session
             JOIN agent_messages message ON message.session_id = session.id
            WHERE session.task_id = t.id
              AND message.role = 'user'
              AND message.message_type = 'message'
            ORDER BY message.created_at DESC, message.seq DESC, message.id DESC
            LIMIT 1
         ) latest_run ON TRUE
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT $5`,
      [
        projectIds,
        principal.userId,
        position?.updated_at ?? null,
        position?.id ?? null,
        limit + 1,
        input.project_id === undefined,
        principal.teamId,
      ],
    );
    const hasMore = result.rows.length > limit;
    const retainedRows = result.rows.slice(0, limit);
    const items = retainedRows.flatMap((row) => {
      const dto = chatDto(row);
      return dto ? [dto] : [];
    });
    const tail = retainedRows.at(-1);
    return {
      items,
      has_more: hasMore,
      next_cursor:
        hasMore && tail
          ? this.cursors.encode({
              principal,
              tool: "list_chats",
              resource: input.project_id ?? null,
              filters,
              position: { updated_at: tail.cursor_updated_at, id: tail.id },
            })
          : null,
    };
  }

  async getChat(principal: ExternalPrincipal, input: GetChatInput) {
    await authorizeExternalChat(this.pool, principal, input.chat_id);
    const result = await this.pool.query<ChatRow>(
      `SELECT t.id::text,
              resolved_project.id::text AS project_id,
              resolved_project.name AS project_name,
              t.title,
              t.status,
              latest_run.id::text AS latest_run_id,
              latest_run.status AS latest_run_status,
              t.created_at,
              t.updated_at
         FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
         LEFT JOIN projects direct_project ON direct_project.id = t.project_id
         LEFT JOIN projects inbox_project
           ON t.project_id IS NULL AND inbox_project.team_id = t.team_id
          AND inbox_project.kind = 'inbox' AND inbox_project.status = 'active'
         JOIN projects resolved_project ON resolved_project.id = COALESCE(direct_project.id, inbox_project.id)
         LEFT JOIN LATERAL (
           SELECT message.id, session.status
             FROM agent_sessions session
             JOIN agent_messages message ON message.session_id = session.id
            WHERE session.task_id = t.id
              AND message.role = 'user'
              AND message.message_type = 'message'
            ORDER BY message.created_at DESC, message.seq DESC, message.id DESC
            LIMIT 1
         ) latest_run ON TRUE
        WHERE t.id = $1 AND resolved_project.status = 'active' AND t.archived_at IS NULL`,
      [input.chat_id],
    );
    const chat = result.rows[0] ? chatDto(result.rows[0]) : null;
    if (!chat) throw connectNotFound();

    const limit = Math.min(input.limit ?? CONNECT_PAGE_DEFAULT, CONNECT_PAGE_MAX);
    let rawCursor = input.cursor
      ? toTaskConversationOrderKey(
          this.cursors.decode(
            input.cursor,
            { principal, tool: "get_chat", resource: input.chat_id },
            messagePositionSchema,
          ),
        )
      : undefined;
    let moreRaw = true;
    let scannedPages = 0;
    let scanPoint: TaskConversationRow | undefined;
    let projected: Array<{ row: TaskConversationRow; dto: ChatMessageDto }> = [];

    while (projected.length < limit + 1 && moreRaw && scannedPages < MAX_CHAT_RAW_SCAN_PAGES) {
      const page = await this.loadConversationRows(this.pool, {
        taskId: input.chat_id,
        limit: 500,
        ...(rawCursor ? { cursor: rawCursor } : {}),
      });
      scannedPages += 1;
      const publicRows = page.rows.flatMap((row) => {
        const item = serializeTaskConversationRow(row);
        return item?.type === "message"
          ? [
              {
                row,
                dto: chatMessageDto({
                  id: item.id,
                  role: item.role,
                  text: item.text,
                  created_at: item.created_at,
                }),
              },
            ]
          : [];
      });
      projected = [...publicRows, ...projected].slice(-(limit + 1));
      moreRaw = page.hasMore;
      const oldestRaw = page.rows[0];
      scanPoint = oldestRaw;
      if (!moreRaw || !oldestRaw) break;
      rawCursor = orderKeyFromRow(oldestRaw);
    }

    const hasMore = projected.length > limit || moreRaw;
    const retained = projected.slice(-limit);
    const cursorRow = projected.length > limit ? retained[0]?.row : scanPoint;
    return {
      chat,
      messages: retained.map(({ dto }) => dto),
      untrusted: true as const,
      preamble: UNTRUSTED_CONTENT_PREAMBLE,
      has_more: hasMore,
      next_cursor:
        hasMore && cursorRow
          ? this.cursors.encode({
              principal,
              tool: "get_chat",
              resource: input.chat_id,
              position: fromTaskConversationOrderKey(orderKeyFromRow(cursorRow)),
            })
          : null,
    };
  }
}

export async function authorizeExternalChat(
  pool: PgPool,
  principal: ExternalPrincipal,
  chatId: string,
): Promise<AuthorizedChat> {
  const result = await pool.query<{
    created_by: string | null;
    team_id: string | null;
    project_id: string | null;
    project_kind: string | null;
    task_project_id: string | null;
  }>(
    `SELECT t.created_by::text,
            t.team_id::text,
            t.project_id::text AS task_project_id,
            resolved_project.id::text AS project_id,
            resolved_project.kind AS project_kind
       FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
       LEFT JOIN projects direct_project ON direct_project.id = t.project_id
       LEFT JOIN projects inbox_project
         ON t.project_id IS NULL AND inbox_project.team_id = t.team_id
        AND inbox_project.kind = 'inbox' AND inbox_project.status = 'active'
       JOIN projects resolved_project ON resolved_project.id = COALESCE(direct_project.id, inbox_project.id)
      WHERE t.id = $1 AND t.archived_at IS NULL AND resolved_project.status = 'active'`,
    [chatId],
  );
  const row = result.rows[0];
  if (!row?.project_id || !row.project_kind) throw connectNotFound();
  if (row.project_kind === "inbox" && row.created_by !== principal.userId) throw connectNotFound();
  const actor = await loadExternalActor(pool, principal);
  // Access follows the chat itself: one outside any project is judged as a project-less
  // chat (its creator's), not through the Default Project it is listed under — that
  // project is closed to a member whose team group sees only their own work.
  const allowed = await authorizeTaskAccess(
    pool,
    { id: chatId, createdBy: row.created_by, teamId: row.team_id, projectId: row.task_project_id },
    actor,
    "view",
  );
  if (!allowed) throw connectNotFound();
  return {
    createdBy: row.created_by,
    teamId: row.team_id,
    projectId: row.project_id,
    projectKind: row.project_kind,
  };
}

function toTaskConversationOrderKey(position: z.infer<typeof messagePositionSchema>): TaskConversationOrderKey {
  return {
    sessionCreatedAt: new Date(position.session_created_at),
    sessionId: position.session_id,
    messageSeq: position.message_seq,
    messageId: position.message_id,
  };
}

function fromTaskConversationOrderKey(position: TaskConversationOrderKey): z.infer<typeof messagePositionSchema> {
  return {
    session_created_at: position.sessionCreatedAt.toISOString(),
    session_id: position.sessionId,
    message_seq: position.messageSeq,
    message_id: position.messageId,
  };
}
