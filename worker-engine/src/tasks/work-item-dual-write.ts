import type { PoolClient } from "pg";
import pg from "pg";
import type { PgPool } from "@/db/pool.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { LEGACY_AGENT_PROVIDER_SQL, LEGACY_ASSIGNEE_KIND_SQL } from "./work-item-assignee-sql.ts";

/** Called only within the transaction that creates the legacy chat row; independent of read flags. */
export async function dualWriteTaskWorkItem(
  db: Pick<PoolClient, "query">,
  taskId: string,
  input: {
    description?: string | null;
    createdVia?: "board" | "teammate_assign" | "marketplace" | "agent" | "message";
  } = {},
): Promise<void> {
  // Hidden project-transfer runtime tasks have neither team nor project and are intentionally exempt.
  // They are not user-visible board tasks; preserving that boundary requires no synthetic team.
  // Inbox projects are maintained by ensure_team_inbox_project (migration 093).
  // Keep tasks.project_id nullable: only the board projection uses the team's inbox.
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO work_items(id,team_id,project_id,title,description,stage,assignee_kind,assignee_user_id,agent_provider,
      created_by,created_via,completed_at,archived_at,created_at)
     SELECT t.id,t.team_id,COALESCE(t.project_id,(SELECT p.id FROM projects p WHERE p.team_id=t.team_id AND p.kind='inbox' LIMIT 1)),
       left(COALESCE(NULLIF(btrim(t.title),''),'Untitled task'),300),left(NULLIF(btrim($2::text),''),20000),map_task_stage(t.status),
       ${LEGACY_ASSIGNEE_KIND_SQL},
       t.assigned_to,${LEGACY_AGENT_PROVIDER_SQL},
       t.created_by,$3,CASE WHEN map_task_stage(t.status)='done' THEN t.last_activity_at END,t.archived_at,t.created_at
       FROM tasks t WHERE t.id=$1 AND ${legacyTaskKindSql("t")} AND t.team_id IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM work_item_chats l WHERE l.chat_id=t.id AND l.role='primary' AND l.unlinked_at IS NULL)
     ON CONFLICT(id) DO NOTHING RETURNING id`,
    [taskId, input.description ?? null, input.createdVia ?? "board"],
  );
  if (!inserted.rows[0]) return;
  await db.query(
    `INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via,linked_by)
    SELECT id,id,'primary','create',created_by FROM work_items WHERE id=$1`,
    [taskId],
  );
  await db.query(
    `INSERT INTO work_item_events(work_item_id,actor_user_id,type,source_chat_id,version_after)
    SELECT id,created_by,'created',id,version FROM work_items WHERE id=$1`,
    [taskId],
  );
}

/** Delete the legacy chat and its same-id primary task atomically. User deletion cascades task events and related links; creation compensation calls this only for its newly created chat. */
export async function deleteTaskAndPrimaryWorkItem(db: Pick<PoolClient, "query">, taskId: string): Promise<boolean> {
  return withWorkItemTransaction(db, async (client) => {
    await client.query(
      `DELETE FROM work_items WHERE id IN(
      SELECT w.work_item_id FROM work_item_chats w WHERE w.chat_id=$1 AND w.role='primary' AND w.unlinked_at IS NULL)`,
      [taskId],
    );
    const result = await client.query("DELETE FROM tasks WHERE id=$1", [taskId]);
    return (result.rowCount ?? 0) > 0;
  });
}

/** Sync only fields owned by this legacy write; PATCH field edits retain ownership. */
export async function syncLegacyTaskWorkItem(
  db: Pick<PoolClient, "query">,
  taskId: string,
  actorUserId: string | null = null,
  options: { settled?: boolean; stage?: boolean; personStage?: boolean; assignee?: boolean } = {},
): Promise<void> {
  // Acquire the row before the statement snapshot that reads PATCH ownership events.
  // If PATCH held the row, its committed event must be visible to the next query.
  await db.query(
    `SELECT w.id FROM work_items w JOIN work_item_chats l ON l.work_item_id=w.id
    WHERE l.chat_id=$1 AND l.role='primary' AND l.unlinked_at IS NULL FOR UPDATE OF w`,
    [taskId],
  );
  await db.query(
    `WITH changed AS (
  SELECT w.id,w.title AS old_title,w.stage AS old_stage,w.assignee_kind AS old_kind,w.assignee_user_id AS old_user,w.agent_provider AS old_provider,
    left(COALESCE(NULLIF(btrim(t.title),''),'Untitled task'),300) AS title,
    CASE WHEN ($4::boolean OR $3::boolean) AND ($5::boolean OR NOT EXISTS(
      SELECT 1 FROM work_item_events e WHERE e.work_item_id=w.id AND e.source_chat_id IS NULL
      AND (e.after->'manual_fields' ? 'stage' OR (e.before ? 'stage' AND e.before->'stage' IS DISTINCT FROM e.after->'stage'))
    )) THEN CASE WHEN NOT $5::boolean AND t.status IN ('completed','failed') THEN 'needs_review' ELSE map_task_stage(t.status) END ELSE w.stage END AS stage,
    CASE WHEN owned.assignee THEN ${LEGACY_ASSIGNEE_KIND_SQL} ELSE w.assignee_kind END AS kind,
    CASE WHEN owned.assignee THEN t.assigned_to ELSE w.assignee_user_id END AS person,
    CASE WHEN owned.assignee THEN ${LEGACY_AGENT_PROVIDER_SQL} ELSE w.agent_provider END AS provider
   FROM work_items w JOIN work_item_chats link ON link.work_item_id=w.id AND link.role='primary' AND link.unlinked_at IS NULL
   JOIN tasks t ON t.id=link.chat_id
   CROSS JOIN LATERAL(SELECT $6::boolean AND NOT EXISTS(SELECT 1 FROM work_item_events e
     WHERE e.work_item_id=w.id AND e.source_chat_id IS NULL AND (e.after->'manual_fields' ? 'assignee' OR (e.before ? 'assignee_kind'
     AND (e.before->'assignee_kind',e.before->'assignee_user_id',e.before->'agent_provider')
       IS DISTINCT FROM (e.after->'assignee_kind',e.after->'assignee_user_id',e.after->'agent_provider')))) AS assignee) owned
   WHERE t.id=$1 AND w.archived_at IS NULL FOR UPDATE OF w
 ), updated AS (
  UPDATE work_items w SET title=c.title,stage=c.stage,assignee_kind=c.kind,assignee_user_id=c.person,agent_provider=c.provider,
   completed_at=CASE WHEN c.stage='done' THEN COALESCE(w.completed_at,now()) END,version=w.version+1
   FROM changed c WHERE w.id=c.id AND (w.title,w.stage,w.assignee_kind,w.assignee_user_id,w.agent_provider)
    IS DISTINCT FROM (c.title,c.stage,c.kind,c.person,c.provider)
   RETURNING w.id,w.version,c.old_title,c.old_stage,c.old_kind,c.old_user,c.old_provider,c.title,c.stage,c.kind,c.person,c.provider
 ) INSERT INTO work_item_events(work_item_id,actor_user_id,type,source_chat_id,before,after,version_after)
 SELECT u.id,$2,event.type,$1,event.before,event.after,u.version FROM updated u CROSS JOIN LATERAL (
  SELECT 'stage_changed'::text AS type,jsonb_build_object('stage',u.old_stage) AS before,jsonb_build_object('stage',u.stage) AS after WHERE u.old_stage IS DISTINCT FROM u.stage
  UNION ALL SELECT 'titled',jsonb_build_object('title',u.old_title),jsonb_build_object('title',u.title) WHERE u.old_title IS DISTINCT FROM u.title
  UNION ALL SELECT 'assigned',jsonb_build_object('kind',u.old_kind,'user_id',u.old_user,'provider',u.old_provider),jsonb_build_object('kind',u.kind,'user_id',u.person,'provider',u.provider)
    WHERE (u.old_kind,u.old_user,u.old_provider) IS DISTINCT FROM (u.kind,u.person,u.provider)
 ) event`,
    [
      taskId,
      actorUserId,
      options.settled ?? false,
      options.stage ?? false,
      options.personStage ?? false,
      options.assignee ?? false,
    ],
  );
}

/** Reuses an existing caller transaction, or owns a short transaction on a pool. */
export async function withWorkItemTransaction<T>(
  pool: Pick<PgPool, "query">,
  write: (db: Pick<PoolClient, "query">) => Promise<T>,
): Promise<T> {
  if (!(pool instanceof pg.Pool)) return write(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await write(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
