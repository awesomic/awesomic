import { Buffer } from "node:buffer";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { CHAT_CONTENT_AT, CHAT_MESSAGE_JOINS } from "@/lib/readable-chat-message.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import {
  type ChatParticipant,
  effectiveCollaboratorSql,
  legacyCreatorTaskExistsSql,
  loadChatParticipantSummaries,
  projectTeamMemberSql,
  teamMembershipSql,
} from "@/projects/collaboration.ts";
import { externalTalentChatScopeSql, externalTalentGrantSql } from "@/projects/external-talent-access.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import { isValidUUID, ValidationError } from "@/shared/index.ts";
import { taskOwnedBySql } from "@/tasks/task-ownership-sql.ts";

export const SIDEBAR_PROJECT_LIMIT = 10;
export const SIDEBAR_EXPANDED_PROJECT_LIMIT = 5;
export const SIDEBAR_CHAT_LIMIT = 20;
export const SIDEBAR_SEARCH_LIMIT = 20;

const SEARCH_MAX_LENGTH = 100;
const CHAT_PATH = /^\/sidebar-navigation\/projects\/([a-f0-9-]{36})\/chats$/i;

interface SidebarCursor {
  activityAt: Date;
  id: string;
  favoriteRank?: number;
  kind?: "project" | "chat";
  excludedActiveId?: string | null;
}

interface ProjectRow extends Record<string, unknown> {
  id: string;
  name: string;
  is_favorite: boolean;
  can_rename: boolean;
  client_name: string | null;
  activity_at: Date | string;
  has_running_activity: boolean;
}

interface ChatRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  title: string | null;
  status: string;
  activity_at: Date | string;
  content_at: Date | string | null;
  provider: string | null;
  session_status: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar_url: string | null;
  creator_id: string | null;
  creator_name: string | null;
  creator_avatar_url: string | null;
  row_number?: number | string;
}

interface SearchRow extends Record<string, unknown> {
  kind: "project" | "chat";
  id: string;
  project_id: string;
  label: string;
  activity_at: Date | string;
}

interface SidebarNavigationRequest {
  expandedProjectIds: string[];
  activeProjectId: string | null;
  activeTaskId: string | null;
  cursor: SidebarCursor | null;
}

function parseUuid(raw: string | null, field: string): string | null {
  if (raw === null || raw === "") return null;
  if (!isValidUUID(raw)) throw new ValidationError(`${field} must be a UUID`);
  return raw;
}

function encodeCursor(cursor: {
  activityAt: Date | string;
  id: string;
  favoriteRank?: number;
  kind?: "project" | "chat";
  excludedActiveId?: string | null;
}): string {
  return Buffer.from(
    JSON.stringify({
      a: new Date(cursor.activityAt).toISOString(),
      i: cursor.id,
      ...(cursor.favoriteRank === undefined ? {} : { f: cursor.favoriteRank }),
      ...(cursor.kind === undefined ? {} : { k: cursor.kind }),
      ...(cursor.excludedActiveId === undefined ? {} : { x: cursor.excludedActiveId }),
    }),
  ).toString("base64url");
}

function parseCursor(raw: string | null, shape: "project" | "chat" | "search"): SidebarCursor | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ValidationError("cursor is invalid");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("cursor is invalid");
  const record = value as Record<string, unknown>;
  const expectedKeys =
    shape === "project" ? ["a", "f", "i", "x"] : shape === "search" ? ["a", "i", "k"] : ["a", "i", "x"];
  const actualKeys = Object.keys(record).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new ValidationError("cursor is invalid");
  }
  const activityAt = typeof record.a === "string" ? new Date(record.a) : null;
  if (!activityAt || !Number.isFinite(activityAt.getTime()) || typeof record.i !== "string" || !isValidUUID(record.i)) {
    throw new ValidationError("cursor is invalid");
  }
  if (shape === "project" && record.f !== 0 && record.f !== 1) throw new ValidationError("cursor is invalid");
  if (shape === "search" && record.k !== "project" && record.k !== "chat") {
    throw new ValidationError("cursor is invalid");
  }
  if (shape !== "search" && record.x !== null && (typeof record.x !== "string" || !isValidUUID(record.x))) {
    throw new ValidationError("cursor is invalid");
  }
  return {
    activityAt,
    id: record.i,
    ...(shape === "project" ? { favoriteRank: record.f as number } : {}),
    ...(shape === "search" ? { kind: record.k as "project" | "chat" } : {}),
    ...(shape === "search" ? {} : { excludedActiveId: record.x as string | null }),
  };
}

export function parseSidebarNavigationRequest(req: Request): SidebarNavigationRequest {
  const url = new URL(req.url);
  const allowed = new Set(["expanded_project_ids", "active_project_id", "active_task_id", "cursor"]);
  if ([...url.searchParams.keys()].some((key) => !allowed.has(key))) {
    throw new ValidationError("request contains unsupported query parameters");
  }
  const expandedRaw = url.searchParams.get("expanded_project_ids");
  const expandedProjectIds: string[] = [];
  for (const id of expandedRaw?.split(",").filter(Boolean) ?? []) {
    const parsed = parseUuid(id, "expanded_project_ids");
    if (parsed && !expandedProjectIds.includes(parsed)) expandedProjectIds.push(parsed);
  }
  if (expandedProjectIds.length > SIDEBAR_EXPANDED_PROJECT_LIMIT) {
    throw new ValidationError(`expanded_project_ids may contain at most ${SIDEBAR_EXPANDED_PROJECT_LIMIT} UUIDs`);
  }
  return {
    expandedProjectIds,
    activeProjectId: parseUuid(url.searchParams.get("active_project_id"), "active_project_id"),
    activeTaskId: parseUuid(url.searchParams.get("active_task_id"), "active_task_id"),
    cursor: parseCursor(url.searchParams.get("cursor"), "project"),
  };
}

export function replaceWithActiveCandidate<T extends { id: string }>(
  ordinary: readonly T[],
  active: T | null,
  limit: number,
): { items: T[]; cursorAnchor: T | null; hasMore: boolean; injectedActiveId: string | null } {
  const visible = ordinary.slice(0, limit);
  let hasMore = ordinary.length > limit;
  let injectedActiveId: string | null = null;
  if (active && !visible.some((row) => row.id === active.id)) {
    if (visible.length === limit) {
      visible.pop();
      hasMore = true;
    }
    visible.push(active);
    injectedActiveId = active.id;
  }
  const activeWasOrdinary = active ? ordinary.slice(0, limit).some((row) => row.id === active.id) : false;
  const ordinaryIds = new Set(visible.filter((row) => activeWasOrdinary || row.id !== active?.id).map((row) => row.id));
  const cursorAnchor =
    [...ordinary]
      .slice(0, limit)
      .reverse()
      .find((row) => ordinaryIds.has(row.id)) ?? null;
  return { items: visible, cursorAnchor, hasMore, injectedActiveId };
}

/** The viewer's group rule in their current team ($3), the same in every row. */
const SIDEBAR_VIEWER_SCOPE = viewerScopeSql("$3::uuid", "$1");

const AUTHORIZED_PERSONAL_PROJECTS_CTE = `
personal_authorized_project_ids AS (
  SELECT p.id, p.name, p.updated_at,
         (
           p.kind <> 'inbox'
           AND (
             $2::text = 'admin'
             OR p.created_by = $1
             OR (p.team_id = $3::uuid AND $4::text IN ('owner', 'admin'))
             OR EXISTS (
               SELECT 1
                 FROM project_collaborators edit_collaborator
                WHERE edit_collaborator.project_id = p.id
                  AND edit_collaborator.user_id = $1
                  AND edit_collaborator.role = 'editor'
                  AND edit_collaborator.source = 'manual'
             )
             OR (
               p.team_id = $3::uuid
               AND p.visibility = 'team'
               AND p.default_access = 'edit'
               AND ${SIDEBAR_VIEWER_SCOPE} <> 'own'
               AND NOT EXISTS (
                 SELECT 1
                   FROM project_collaborators explicit_collaborator
                  WHERE explicit_collaborator.project_id = p.id
                    AND explicit_collaborator.user_id = $1
                    AND ${effectiveCollaboratorSql("explicit_collaborator", "$1")}
               )
             )
           )
         ) AS can_rename,
         -- The client's team name, for a talent who works here through the Marketplace grant alone.
         CASE
           WHEN NOT ${teamMembershipSql("p.team_id", "$1")} AND ${externalTalentGrantSql("p.id", "$1")}
             THEN (SELECT client_team.name FROM teams client_team WHERE client_team.id = p.team_id)
         END AS client_name
    FROM projects p
   WHERE p.status = 'active'
     AND (
       p.created_by = $1
       OR EXISTS (
         SELECT 1
           FROM project_collaborators personal_collaborator
          WHERE personal_collaborator.project_id = p.id
            AND personal_collaborator.user_id = $1
            AND ${effectiveCollaboratorSql("personal_collaborator", "$1")}
       )
       OR EXISTS (
         SELECT 1
           FROM (SELECT * FROM tasks personal_task WHERE ${legacyTaskKindSql("personal_task")}) personal_task
          WHERE personal_task.project_id = p.id
            AND ${taskOwnedBySql("personal_task", "$1")}
       )
     )
     AND (
       $2::text = 'admin'
       OR p.created_by = $1
       OR EXISTS (
         SELECT 1
           FROM project_collaborators current_collaborator
          WHERE current_collaborator.project_id = p.id
            AND current_collaborator.user_id = $1
            AND ${effectiveCollaboratorSql("current_collaborator", "$1")}
       )
       OR (
         $3::uuid IS NOT NULL
         AND p.team_id = $3::uuid
         AND (
           $4::text IN ('owner', 'admin')
           OR (p.visibility = 'team' AND ${SIDEBAR_VIEWER_SCOPE} <> 'own')
           OR ${SIDEBAR_VIEWER_SCOPE} = 'all'
         )
       )
       OR (
         (p.team_id <> $3::uuid OR $3::uuid IS NULL)
         AND ${legacyCreatorTaskExistsSql("p.id", "$1")}
       )
     )
     AND (
       $2::text = 'admin'
       OR ${projectTeamMemberSql("p.team_id", "$1", "$3::uuid")}
       OR ${externalTalentGrantSql("p.id", "$1")}
     )
),
authorized_personal_projects AS (
  SELECT authorized_project.id, authorized_project.name, authorized_project.can_rename,
         authorized_project.client_name,
         GREATEST(
           authorized_project.updated_at,
           COALESCE(personal_activity.activity_at, authorized_project.updated_at)
         ) AS activity_at,
         CASE WHEN pf.user_id IS NULL THEN 0 ELSE 1 END AS favorite_rank,
         (pf.user_id IS NOT NULL) AS is_favorite,
         EXISTS (
           SELECT 1
             FROM (SELECT * FROM tasks busy_task WHERE ${legacyTaskKindSql("busy_task")}) busy_task
             JOIN agent_sessions busy_session
               ON busy_session.task_id = busy_task.id
              AND busy_session.status <> 'archived'
            WHERE busy_task.project_id = authorized_project.id
              AND ${taskOwnedBySql("busy_task", "$1")}
              AND busy_session.status IN ('queued', 'running')
         ) AS has_running_activity
    FROM personal_authorized_project_ids authorized_project
    LEFT JOIN project_favorites pf
      ON pf.project_id = authorized_project.id AND pf.user_id = $1
    -- Canonical chat activity (tasks.last_activity_at, migration 322) of the
    -- viewer's own chats in the project: created by them or assigned to them.
    LEFT JOIN LATERAL (
      SELECT MAX(personal_task.last_activity_at) AS activity_at
        FROM (SELECT * FROM tasks personal_task WHERE ${legacyTaskKindSql("personal_task")}) personal_task
       WHERE personal_task.project_id = authorized_project.id
         AND ${taskOwnedBySql("personal_task", "$1")}
    ) personal_activity ON true
)`;

/**
 * The viewer's own chats in a project, plus the Human tasks they are the primary talent
 * of: a talent's Human task sits under the client project in their sidebar. A talent on
 * the Marketplace grant alone then sees only their task's chats.
 */
function sidebarChatSql(alias: string): string {
  // The third leg is the client's Agent chat a talent was brought into (Bring a Talent, #4914).
  return `(${taskOwnedBySql(alias, "$1")}
    OR ${alias}.id IN (SELECT smt.task_id FROM marketplace_tasks smt WHERE smt.primary_talent_user_id = $1)
    OR (${alias}.source = 'agent' AND ${alias}.marketplace_task_id IN (
      SELECT smt.marketplace_task_id FROM marketplace_tasks smt WHERE smt.primary_talent_user_id = $1)))
    AND ${externalTalentChatScopeSql(alias, "$1")}`;
}

function authParams(ctx: AuthContext): unknown[] {
  return [ctx.userId, ctx.userRole, ctx.teamId, ctx.teamRole];
}

function projectDto(row: ProjectRow) {
  return {
    id: row.id,
    name: row.name,
    is_favorite: row.is_favorite === true,
    can_rename: row.can_rename === true,
    client_name: row.client_name ?? null,
    activity_at: new Date(row.activity_at).toISOString(),
    has_running_activity: row.has_running_activity === true,
  };
}

/**
 * The people on an assigned chat, for its row: the assignee (null once they left the task's team)
 * and who assigned it. Both null on a chat nobody assigned.
 */
const CHAT_PEOPLE_SELECT = `assignee_user.id AS assignee_id, assignee_user.name AS assignee_name,
                assignee_user.avatar_url AS assignee_avatar_url,
                creator_user.id AS creator_id, creator_user.name AS creator_name,
                creator_user.avatar_url AS creator_avatar_url`;
const CHAT_PEOPLE_JOINS = `LEFT JOIN users assignee_user
             ON assignee_user.id = t.assigned_to
            AND ${teamMembershipSql("t.team_id", "t.assigned_to")}
           LEFT JOIN users creator_user
             ON creator_user.id = t.created_by
            AND t.assigned_to IS NOT NULL`;

function chatPerson(id: string | null, name: string | null, avatarUrl: string | null) {
  return id ? { id, name, avatar_url: avatarUrl } : null;
}

function chatDto(row: ChatRow, participants: ChatParticipant[] = []) {
  return {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    status: row.status,
    content_at: row.content_at === null ? null : new Date(row.content_at).toISOString(),
    activity_at: new Date(row.activity_at).toISOString(),
    provider: row.provider,
    session_status: row.session_status,
    participants,
    assignee: chatPerson(row.assignee_id ?? null, row.assignee_name ?? null, row.assignee_avatar_url ?? null),
    created_by_user: chatPerson(row.creator_id ?? null, row.creator_name ?? null, row.creator_avatar_url ?? null),
  };
}

export function createSidebarNavigationRoutes(pool: PgPool) {
  async function loadProjectPage(
    ctx: AuthContext,
    cursor: SidebarCursor | null,
    activeProjectId: string | null,
    activeTaskId: string | null,
  ): Promise<{ rows: ProjectRow[]; active: ProjectRow | null }> {
    const params = authParams(ctx);
    let cursorSql = "";
    if (cursor) {
      params.push(cursor.favoriteRank, cursor.activityAt, cursor.id, cursor.excludedActiveId ?? null);
      cursorSql = `WHERE (
        favorite_rank < $5
        OR (favorite_rank = $5 AND (activity_at, id) < ($6::timestamptz, $7::uuid))
      )
      AND ($8::uuid IS NULL OR id <> $8::uuid)`;
    }
    params.push(SIDEBAR_PROJECT_LIMIT + 1);
    const result = await pool.query<ProjectRow>(
      `WITH ${AUTHORIZED_PERSONAL_PROJECTS_CTE}
       SELECT id, name, is_favorite, can_rename, client_name, activity_at, has_running_activity
         FROM authorized_personal_projects
         ${cursorSql}
        ORDER BY favorite_rank DESC, activity_at DESC, id DESC
        LIMIT $${params.length}`,
      params,
    );
    let active: ProjectRow | null = null;
    if (activeProjectId || activeTaskId) {
      const activeResult = await pool.query<ProjectRow>(
        `WITH ${AUTHORIZED_PERSONAL_PROJECTS_CTE}
         SELECT id, name, is_favorite, can_rename, client_name, activity_at, has_running_activity
           FROM authorized_personal_projects
          WHERE id = COALESCE(
            (
              SELECT active_task.project_id
                FROM (SELECT * FROM tasks active_task WHERE ${legacyTaskKindSql("active_task")}) active_task
               WHERE active_task.id = $6::uuid
                 AND ${taskOwnedBySql("active_task", "$1")}
            ),
            $5::uuid
          )`,
        [...authParams(ctx), activeProjectId, activeTaskId],
      );
      active = activeResult.rows[0] ?? null;
    }
    return { rows: result.rows, active };
  }

  async function loadChats(ctx: AuthContext, projectIds: string[], cursor: SidebarCursor | null): Promise<ChatRow[]> {
    if (projectIds.length === 0) return [];
    const params = [...authParams(ctx), projectIds];
    let cursorSql = "";
    if (cursor) {
      params.push(cursor.activityAt, cursor.id, cursor.excludedActiveId ?? null);
      cursorSql = `AND (t.last_activity_at, t.id) < ($6::timestamptz, $7::uuid)
                   AND ($8::uuid IS NULL OR t.id <> $8::uuid)`;
    }
    params.push(SIDEBAR_CHAT_LIMIT + 1);
    return (
      await pool.query<ChatRow>(
        // Rank on the stored activity first, so the content/unread and
        // session decorations run only for the rows the rail shows. Each
        // project reads only its own newest page: ranking every chat of the
        // projects at once let the planner expect thousands of rows and hash
        // the whole tasks table to decorate a page of 21.
        `WITH ${AUTHORIZED_PERSONAL_PROJECTS_CTE},
         ranked_chats AS (
           SELECT page.id, page.row_number
             FROM authorized_personal_projects app
            CROSS JOIN LATERAL (
              SELECT t.id,
                     ROW_NUMBER() OVER (ORDER BY t.last_activity_at DESC, t.id DESC) AS row_number
                FROM tasks t
               WHERE t.project_id = app.id
                 AND ${legacyTaskKindSql("t")}
                 AND ${sidebarChatSql("t")}
                 AND t.archived_at IS NULL
                 ${cursorSql}
               ORDER BY t.last_activity_at DESC, t.id DESC
               LIMIT $${params.length}
            ) page
            WHERE app.id = ANY($5::uuid[])
         )
         SELECT t.id, t.project_id, t.title, t.status,
                t.last_activity_at AS activity_at,
                ${CHAT_CONTENT_AT} AS content_at,
                s.provider, s.status AS session_status, ranked.row_number,
                ${CHAT_PEOPLE_SELECT}
           FROM ranked_chats ranked
           JOIN (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t ON t.id = ranked.id
           ${CHAT_PEOPLE_JOINS}
           LEFT JOIN LATERAL (
             SELECT session.provider, session.status
               FROM agent_sessions session
              WHERE session.task_id = t.id AND session.status <> 'archived'
              ORDER BY COALESCE(session.last_message_at, session.updated_at, session.created_at) DESC, session.id DESC
              LIMIT 1
           ) s ON true
           ${CHAT_MESSAGE_JOINS}
          ORDER BY t.project_id, ranked.row_number`,
        params,
      )
    ).rows;
  }

  async function loadActiveChat(
    ctx: AuthContext,
    taskId: string | null,
    projectIds: string[],
  ): Promise<ChatRow | null> {
    if (!taskId || projectIds.length === 0) return null;
    const result = await pool.query<ChatRow>(
      `WITH ${AUTHORIZED_PERSONAL_PROJECTS_CTE}
       SELECT t.id, t.project_id, t.title, t.status,
              t.last_activity_at AS activity_at,
              ${CHAT_CONTENT_AT} AS content_at,
              s.provider, s.status AS session_status,
              ${CHAT_PEOPLE_SELECT}
         FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
         JOIN authorized_personal_projects app ON app.id = t.project_id
         ${CHAT_PEOPLE_JOINS}
         LEFT JOIN LATERAL (
           SELECT session.provider, session.status
             FROM agent_sessions session
            WHERE session.task_id = t.id AND session.status <> 'archived'
            ORDER BY COALESCE(session.last_message_at, session.updated_at, session.created_at) DESC, session.id DESC
            LIMIT 1
         ) s ON true
         ${CHAT_MESSAGE_JOINS}
        WHERE t.id = $5::uuid
          AND t.archived_at IS NULL
          AND ${sidebarChatSql("t")}
          AND t.project_id = ANY($6::uuid[])`,
      [...authParams(ctx), taskId, projectIds],
    );
    return result.rows[0] ?? null;
  }

  async function list(req: Request, ctx: AuthContext): Promise<Response> {
    const input = parseSidebarNavigationRequest(req);
    const projectPage = await loadProjectPage(
      ctx,
      input.cursor,
      input.cursor ? null : input.activeProjectId,
      input.cursor ? null : input.activeTaskId,
    );
    const projectResult = replaceWithActiveCandidate(projectPage.rows, projectPage.active, SIDEBAR_PROJECT_LIMIT);
    const visibleExpanded = [...new Set(input.expandedProjectIds)]
      .filter((id) => projectResult.items.some((project) => project.id === id))
      .slice(0, SIDEBAR_EXPANDED_PROJECT_LIMIT);
    const chatRows = await loadChats(ctx, visibleExpanded, null);
    const activeChat = await loadActiveChat(ctx, input.activeTaskId, visibleExpanded);
    const participantsByTask = await loadChatParticipantSummaries(
      pool,
      [...chatRows, ...(activeChat ? [activeChat] : [])].map((chat) => chat.id),
      ctx.userId,
    );
    const projects = projectResult.items.map((row) => {
      const ordinary = chatRows.filter((chat) => chat.project_id === row.id);
      const active = activeChat?.project_id === row.id ? activeChat : null;
      const chatResult = replaceWithActiveCandidate(ordinary, active, SIDEBAR_CHAT_LIMIT);
      return {
        ...projectDto(row),
        ...(visibleExpanded.includes(row.id)
          ? {
              chats: chatResult.items.map((chat) => chatDto(chat, participantsByTask.get(chat.id) ?? [])),
              chats_next_cursor:
                chatResult.hasMore && chatResult.cursorAnchor
                  ? encodeCursor({
                      activityAt: chatResult.cursorAnchor.activity_at,
                      id: chatResult.cursorAnchor.id,
                      excludedActiveId: chatResult.injectedActiveId,
                    })
                  : null,
              chats_has_more: chatResult.hasMore,
            }
          : {}),
      };
    });
    return jsonResponse({
      projects,
      active_project_id: projectPage.active?.id ?? null,
      next_cursor:
        projectResult.hasMore && projectResult.cursorAnchor
          ? encodeCursor({
              activityAt: projectResult.cursorAnchor.activity_at,
              id: projectResult.cursorAnchor.id,
              favoriteRank: projectResult.cursorAnchor.is_favorite ? 1 : 0,
              excludedActiveId: input.cursor?.excludedActiveId ?? projectResult.injectedActiveId,
            })
          : null,
      has_more: projectResult.hasMore,
    });
  }

  async function listProjectChats(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const allowed = new Set(["cursor", "active_task_id"]);
    if ([...url.searchParams.keys()].some((key) => !allowed.has(key))) {
      throw new ValidationError("request contains unsupported query parameters");
    }
    const projectId = parseUuid(url.pathname.match(CHAT_PATH)?.[1] ?? null, "project_id");
    if (!projectId) throw new ValidationError("project_id must be a UUID");
    const cursor = parseCursor(url.searchParams.get("cursor"), "chat");
    const activeTaskId = cursor ? null : parseUuid(url.searchParams.get("active_task_id"), "active_task_id");
    const ordinary = await loadChats(ctx, [projectId], cursor);
    const active = await loadActiveChat(ctx, activeTaskId, [projectId]);
    const result = replaceWithActiveCandidate(ordinary, active, SIDEBAR_CHAT_LIMIT);
    const participantsByTask = await loadChatParticipantSummaries(
      pool,
      result.items.map((chat) => chat.id),
      ctx.userId,
    );
    return jsonResponse({
      project_id: projectId,
      chats: result.items.map((chat) => chatDto(chat, participantsByTask.get(chat.id) ?? [])),
      next_cursor:
        result.hasMore && result.cursorAnchor
          ? encodeCursor({
              activityAt: result.cursorAnchor.activity_at,
              id: result.cursorAnchor.id,
              excludedActiveId: cursor?.excludedActiveId ?? result.injectedActiveId,
            })
          : null,
      has_more: result.hasMore,
    });
  }

  async function search(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const allowed = new Set(["q", "cursor"]);
    if ([...url.searchParams.keys()].some((key) => !allowed.has(key))) {
      throw new ValidationError("request contains unsupported query parameters");
    }
    const query = url.searchParams.get("q")?.trim() ?? "";
    if (!query || query.length > SEARCH_MAX_LENGTH) {
      throw new ValidationError(`q must contain between 1 and ${SEARCH_MAX_LENGTH} characters`);
    }
    const cursor = parseCursor(url.searchParams.get("cursor"), "search");
    const escaped = query.toLocaleLowerCase().replace(/[%_\\]/g, "\\$&");
    const params = [...authParams(ctx), `%${escaped}%`];
    let cursorSql = "";
    let chatCursorSql = "";
    if (cursor) {
      params.push(cursor.activityAt, cursor.kind, cursor.id);
      cursorSql = `WHERE (activity_at, kind, id) < ($6::timestamptz, $7::text, $8::uuid)`;
      chatCursorSql = `AND (t.last_activity_at, 'chat'::text, t.id) < ($6::timestamptz, $7::text, $8::uuid)`;
    }
    params.push(SIDEBAR_SEARCH_LIMIT + 1);
    const rows = (
      await pool.query<SearchRow>(
        `WITH ${AUTHORIZED_PERSONAL_PROJECTS_CTE},
         matches AS (
           SELECT 'project'::text AS kind, app.id, app.id AS project_id, app.name AS label,
                  app.activity_at
             FROM authorized_personal_projects app
            WHERE lower(app.name) LIKE $5 ESCAPE '\\'
           UNION ALL
           -- Each project reads only its own newest matches past the cursor, so no
           -- project contributes more than the page and none is hashed whole.
           SELECT 'chat'::text AS kind, chat.id, app.id AS project_id, chat.label, chat.activity_at
             FROM authorized_personal_projects app
            CROSS JOIN LATERAL (
              SELECT t.id, COALESCE(t.title, '') AS label, t.last_activity_at AS activity_at
                FROM tasks t
               WHERE t.project_id = app.id
                 AND ${legacyTaskKindSql("t")}
                 AND ${sidebarChatSql("t")}
                 AND t.archived_at IS NULL
                 AND lower(COALESCE(t.title, '')) LIKE $5 ESCAPE '\\'
                 ${chatCursorSql}
               ORDER BY t.last_activity_at DESC, t.id DESC
               LIMIT $${params.length}
            ) chat
         )
         SELECT kind, id, project_id, label, activity_at
           FROM matches
           ${cursorSql}
          ORDER BY activity_at DESC, kind DESC, id DESC
          LIMIT $${params.length}`,
        params,
      )
    ).rows;
    const visible = rows.slice(0, SIDEBAR_SEARCH_LIMIT);
    const anchor = visible.at(-1);
    return jsonResponse({
      matches: visible.map((row) => ({
        kind: row.kind,
        id: row.id,
        project_id: row.project_id,
        label: row.label,
        activity_at: new Date(row.activity_at).toISOString(),
      })),
      next_cursor:
        rows.length > SIDEBAR_SEARCH_LIMIT && anchor
          ? encodeCursor({ activityAt: anchor.activity_at, kind: anchor.kind, id: anchor.id })
          : null,
      has_more: rows.length > SIDEBAR_SEARCH_LIMIT,
    });
  }

  return { list, listProjectChats, search };
}
