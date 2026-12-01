import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
import { workItemVisibleToUserSql } from "./work-item-visibility.ts";

/** Existing board columns keep their wire statuses during the task/chat split. */
export const WORK_ITEM_LEGACY_STATUS_SQL = `CASE wi.stage WHEN 'todo' THEN 'draft' WHEN 'in_progress' THEN 'running' WHEN 'needs_review' THEN 'review' WHEN 'done' THEN 'completed' WHEN 'blocked' THEN 'failed' WHEN 'on_hold' THEN 'on_hold' END`;
export interface WorkItemTaskListFilter {
  limit: number;
  projectId?: string;
  createdBy?: string;
  mine?: boolean;
  status?: string[];
  search?: string;
  cursor?: { lastActivityAt: Date; id: string };
}
export interface WorkItemTaskCard {
  id: string;
  title: string;
  brief: string;
  status: string;
  stage: string;
  created_at: Date;
  updated_at: Date;
  last_activity_at: Date;
  created_by: string | null;
  team_id: string;
  project_id: string;
  assigned_to: string | null;
  assignee_kind: string | null;
  source: "agent" | "human";
  chat_count: number;
  primary_chat_id: string | null;
  project_name: string | null;
  unread: boolean;
  hold_reason: null;
  creator_name: null;
}
/** Tasks-only list; chat feeds deliberately continue to use TaskStore.list. */
export async function listWorkItemTaskCards(
  pool: Pick<PgPool, "query">,
  ctx: AuthContext,
  filter: WorkItemTaskListFilter,
) {
  const args: unknown[] = [ctx.userId, ctx.teamId];
  const bind = (value: unknown) => {
    args.push(value);
    return `$${args.length}`;
  };
  const activity = `date_trunc('milliseconds', GREATEST(wi.updated_at, COALESCE((SELECT MAX(t.last_activity_at) FROM work_item_chats ac JOIN tasks t ON t.id=ac.chat_id WHERE ac.work_item_id=wi.id AND ac.unlinked_at IS NULL AND t.archived_at IS NULL AND ${chatVisibleToUserSql("t", "$1")}), wi.updated_at)))`;
  const where = ["wi.team_id=$2", "wi.archived_at IS NULL", workItemVisibleToUserSql("wi", "$1")];
  if (filter.projectId) where.push(`wi.project_id=${bind(filter.projectId)}::uuid`);
  if (filter.createdBy) where.push(`wi.created_by=${bind(filter.createdBy)}::uuid`);
  if (filter.mine) where.push("(wi.created_by=$1 OR wi.assignee_user_id=$1)");
  if (filter.status) where.push(`${WORK_ITEM_LEGACY_STATUS_SQL}=ANY(${bind(filter.status)}::text[])`);
  if (filter.search) {
    const pattern = `%${filter.search.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    const searchBind = bind(pattern);
    where.push(`(wi.title ILIKE ${searchBind} OR wi.description ILIKE ${searchBind})`);
  }
  if (filter.cursor)
    where.push(
      `(${activity},wi.id)<(${bind(filter.cursor.lastActivityAt)}::timestamptz,${bind(filter.cursor.id)}::uuid)`,
    );
  const limit = bind(filter.limit);
  const result = await pool.query<WorkItemTaskCard>(
    `WITH page AS MATERIALIZED (
    SELECT wi.*, ${activity} AS last_activity_at, ${WORK_ITEM_LEGACY_STATUS_SQL} AS status FROM work_items wi
    WHERE ${where.join(" AND ")} ORDER BY last_activity_at DESC,wi.id DESC LIMIT ${limit}
  ), links AS (
    SELECT wic.work_item_id,COUNT(*)::int AS chat_count,
      (array_agg(wic.chat_id) FILTER (WHERE wic.role='primary'))[1] AS primary_chat_id
    FROM work_item_chats wic JOIN page ON page.id=wic.work_item_id JOIN tasks linked ON linked.id=wic.chat_id
    WHERE wic.unlinked_at IS NULL AND linked.archived_at IS NULL AND ${chatVisibleToUserSql("linked", "$1")} GROUP BY wic.work_item_id
  ) SELECT page.id,page.title,COALESCE(page.description,'') AS brief,page.status,page.stage,
    page.created_at,page.updated_at,page.last_activity_at,page.created_by,
    page.team_id,page.project_id,page.assignee_user_id AS assigned_to,page.assignee_kind,
    CASE WHEN page.assignee_kind IN ('person','talent','match') THEN 'human' ELSE 'agent' END AS source,
    COALESCE(links.chat_count,0) AS chat_count,links.primary_chat_id,
    p.name AS project_name, EXISTS(SELECT 1 FROM work_item_chats uc JOIN tasks ut ON ut.id=uc.chat_id LEFT JOIN chat_read_receipts rr ON rr.task_id=ut.id AND rr.user_id=$1 WHERE uc.work_item_id=page.id AND uc.unlinked_at IS NULL AND ut.archived_at IS NULL AND ${chatVisibleToUserSql("ut", "$1")} AND ut.last_activity_at>COALESCE(rr.last_read_activity_at,'epoch'::timestamptz)) AS unread,
    NULL::text AS hold_reason,NULL::text AS creator_name
    FROM page JOIN projects p ON p.id=page.project_id LEFT JOIN links ON links.work_item_id=page.id
    ORDER BY page.last_activity_at DESC,page.id DESC`,
    args,
  );
  return result.rows;
}
