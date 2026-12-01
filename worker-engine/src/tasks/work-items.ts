import type { PoolClient } from "pg";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  type ChatAccessSeed,
  canEditChat,
  canOpenChat,
  canSendChat,
  chatVisibleToUserSql,
  liveGroupProjectId,
} from "@/projects/chat-access.ts";
import { accessRoleAllows, authorizeProjectForActor } from "@/projects/collaboration.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import type { WorkItem } from "@/shared/types/chat-v1.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { canSeeWorkItem } from "./work-item-visibility.ts";

export type Db = Pick<PgPool, "query">;
export type Assignee = {
  kind: WorkItem["assignee_kind"];
  user_id?: string;
  preferred_talent_id?: string;
  provider?: WorkItem["agent_provider"];
};
export type ItemPatch = {
  version: number;
  title?: string;
  description?: string | null;
  stage?: WorkItem["stage"];
  assignee?: Assignee;
  archived?: boolean;
  done_criteria?: unknown[];
};
export function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Body must be an object");
  return raw as Record<string, unknown>;
}
export function parseAssignee(raw: unknown): Assignee {
  const a = record(raw);
  if (
    a.kind === "talent" &&
    typeof a.preferred_talent_id === "string" &&
    /^[0-9]{1,20}$/.test(a.preferred_talent_id) &&
    a.user_id === undefined &&
    a.provider === undefined
  )
    return { kind: "talent", preferred_talent_id: a.preferred_talent_id };
  if (a.kind === null && a.user_id === undefined && a.provider === undefined) return { kind: null };
  if (
    (a.kind === "person" || a.kind === "talent") &&
    typeof a.user_id === "string" &&
    isValidUUID(a.user_id) &&
    a.provider === undefined
  )
    return { kind: a.kind, user_id: a.user_id };
  // A bare "agent" is valid: which agent works on the task is picked later, in the composer.
  if (a.kind === "agent" && a.user_id === undefined && a.provider === undefined) return { kind: "agent" };
  if (
    a.kind === "agent" &&
    ["claude", "codex", "opencode", "cursor"].includes(String(a.provider)) &&
    a.user_id === undefined
  )
    return { kind: "agent", provider: a.provider as Assignee["provider"] };
  if (a.kind === "match" && a.user_id === undefined && a.provider === undefined) return { kind: "match" };
  throw new ValidationError("Invalid assignee");
}
export function parseWorkItemPatch(raw: unknown): ItemPatch {
  const b = record(raw);
  if (!Number.isInteger(b.version) || Number(b.version) < 1) throw new ValidationError("version is required");
  const p: ItemPatch = { version: Number(b.version) };
  if (b.title !== undefined) {
    if (typeof b.title !== "string" || !b.title.trim() || [...b.title.trim()].length > 300)
      throw new ValidationError("title must contain 1–300 characters");
    p.title = b.title.trim();
  }
  if (b.description !== undefined) {
    if (b.description !== null && (typeof b.description !== "string" || [...b.description].length > 20000))
      throw new ValidationError("description must contain at most 20000 characters");
    p.description = b.description as string | null;
  }
  if (b.stage !== undefined) {
    if (!["todo", "in_progress", "needs_review", "blocked", "on_hold", "done"].includes(String(b.stage)))
      throw new ValidationError("Invalid stage");
    p.stage = b.stage as WorkItem["stage"];
  }
  if (b.assignee !== undefined) p.assignee = parseAssignee(b.assignee);
  if (b.archived !== undefined) {
    if (typeof b.archived !== "boolean") throw new ValidationError("archived must be boolean");
    p.archived = b.archived;
  }
  if (b.done_criteria !== undefined) {
    if (!Array.isArray(b.done_criteria) || b.done_criteria.length > 10)
      throw new ValidationError("At most 10 criteria are allowed");
    p.done_criteria = b.done_criteria;
  }
  return p;
}
export async function transaction<T>(pool: PgPool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const value = await run(db);
    await db.query("COMMIT");
    return value;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}
export async function projectEdit(db: Db, ctx: AuthContext, id: string) {
  if (!accessRoleAllows(await authorizeProjectForActor(db, id, ctx), "edit"))
    throw new ForbiddenError("Project edit access required");
}
export async function loadWorkItem(db: Db, ctx: AuthContext, id: string, edit = false): Promise<WorkItem> {
  const row = (await db.query<WorkItem>("SELECT * FROM work_items WHERE id=$1", [id])).rows[0];
  if (!row || !(await canSeeWorkItem(db, row, ctx))) throw new NotFoundError("work item", id);
  if (edit) await projectEdit(db, ctx, row.project_id);
  return row;
}
export async function chatSeed(db: Db, id: string): Promise<ChatAccessSeed> {
  const row = (
    await db.query<ChatAccessSeed>(
      `SELECT id,kind,project_id AS "projectId",team_id AS "teamId",created_by AS "createdBy",parent_task_id AS "parentTaskId" FROM tasks WHERE id=$1 AND archived_at IS NULL`,
      [id],
    )
  ).rows[0];
  if (!row) throw new NotFoundError("chat", id);
  return row;
}
export async function itemEvent(
  db: Db,
  id: string,
  actor: string,
  type: string,
  version: number,
  before: unknown = null,
  after: unknown = null,
  chatId: string | null = null,
) {
  await db.query(
    "INSERT INTO work_item_events(work_item_id,actor_user_id,type,version_after,before,after,source_chat_id) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)",
    [id, actor, type, version, JSON.stringify(before), JSON.stringify(after), chatId],
  );
}
async function validateAssignee(db: Db, team: string, a: Assignee | undefined) {
  if (
    a?.user_id &&
    !(await db.query("SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2", [team, a.user_id])).rows.length
  )
    throw new ValidationError("Assignee must belong to the task team");
}
export async function resolveWorkItemCreateProject(db: Db, ctx: AuthContext, raw: unknown): Promise<string> {
  const body = record(raw);
  if (body.project_id !== undefined) {
    if (typeof body.project_id !== "string" || !isValidUUID(body.project_id))
      throw new ValidationError("project_id must be a UUID");
    return body.project_id;
  }
  if (typeof body.chat_id !== "string" || !isValidUUID(body.chat_id))
    throw new ValidationError("project_id is required");
  const chat = await chatSeed(db, body.chat_id);
  if (!(await canOpenChat(db, chat, ctx))) throw new ForbiddenError("Chat view access required");
  if (chat.kind === "dm") throw new ValidationError("Choose a project when tracking a DM");
  const connected = chat.kind === "group_chat" ? await liveGroupProjectId(db, chat) : chat.projectId;
  if (connected) return connected;
  const inbox = (
    await db.query<{ id: string }>("SELECT id FROM projects WHERE team_id=$1 AND kind='inbox' LIMIT 1", [chat.teamId])
  ).rows[0];
  if (!inbox) throw new ValidationError("project_id is required");
  return inbox.id;
}
export async function createWorkItem(pool: PgPool, ctx: AuthContext, raw: unknown) {
  const b: Record<string, unknown> = { ...record(raw), project_id: await resolveWorkItemCreateProject(pool, ctx, raw) };
  if (typeof b.project_id !== "string" || !isValidUUID(b.project_id))
    throw new ValidationError("project_id is required");
  const p = parseWorkItemPatch({ ...b, version: 1 });
  if (!p.title && !b.chat_id) throw new ValidationError("title is required");
  return transaction(pool, async (db) => {
    await projectEdit(db, ctx, b.project_id as string);
    const project = (await db.query<{ team_id: string }>("SELECT team_id FROM projects WHERE id=$1", [b.project_id]))
      .rows[0];
    if (!project) throw new NotFoundError("project", String(b.project_id));
    await validateAssignee(db, project.team_id, p.assignee);
    let chatId: string;
    let title = p.title;
    if (b.chat_id !== undefined) {
      if (typeof b.chat_id !== "string" || !isValidUUID(b.chat_id)) throw new ValidationError("Invalid chat_id");
      chatId = b.chat_id;
      await db.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [chatId]);
      const chat = await chatSeed(db, chatId);
      // DMs cannot execute agents; Track instead requires their connected-member send access. A group
      // without a live project tracks into the chosen project or the team inbox, so membership is
      // enough there (the project edit check above still applies to that project).
      const allowed =
        chat.kind === "dm"
          ? (await canSendChat(db, chat, ctx)).ok
          : chat.kind === "group_chat" && !(await liveGroupProjectId(db, chat))
            ? await canOpenChat(db, chat, ctx)
            : await canEditChat(db, chat, ctx);
      if (!allowed) throw new ForbiddenError("Chat edit access required");
      if (chat.teamId !== project.team_id) throw new ValidationError("Chat and task must belong to the same team");
      const existing = (
        await db.query<{ id: string }>(
          "SELECT work_item_id AS id FROM work_item_chats WHERE chat_id=$1 AND role='primary' AND unlinked_at IS NULL",
          [chatId],
        )
      ).rows[0];
      if (existing) {
        let workItem = await loadWorkItem(db, ctx, existing.id);
        if (workItem.archived_at) {
          await projectEdit(db, ctx, workItem.project_id);
          const reopened = (
            await db.query<WorkItem>(
              "UPDATE work_items SET archived_at=NULL,version=version+1 WHERE id=$1 RETURNING *",
              [workItem.id],
            )
          ).rows[0];
          if (!reopened) throw new NotFoundError("work item", workItem.id);
          await itemEvent(db, workItem.id, ctx.userId, "reopened", reopened.version, workItem, reopened, chatId);
          workItem = reopened;
        }
        return { work_item: workItem, primary_chat_id: chatId, created: false };
      }
      title ??=
        (await db.query<{ title: string }>("SELECT title FROM tasks WHERE id=$1", [chatId])).rows[0]?.title ||
        "Untitled task";
    } else {
      chatId = crypto.randomUUID();
      await db.query(
        "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title,status) VALUES($1,'agent',$2,$3,$4,$5,'draft')",
        [chatId, project.team_id, b.project_id, ctx.userId, title],
      );
    }
    title = [...(title ?? "Untitled task")].slice(0, 300).join("");
    const a = p.assignee;
    const item = (
      await db.query<WorkItem>(
        "INSERT INTO work_items(id,team_id,project_id,title,description,assignee_kind,assignee_user_id,agent_provider,created_by,created_via,preferred_talent_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
        [
          chatId,
          project.team_id,
          b.project_id,
          title,
          p.description ?? null,
          a?.kind ?? null,
          a?.user_id ?? null,
          a?.provider ?? null,
          ctx.userId,
          b.chat_id ? "track" : "board",
          a?.preferred_talent_id ?? null,
        ],
      )
    ).rows[0];
    if (!item) throw new NotFoundError("work item", chatId);
    await db.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via,linked_by) VALUES($1,$1,'primary',$2,$3)",
      [chatId, b.chat_id ? "track" : "create", ctx.userId],
    );
    await itemEvent(db, chatId, ctx.userId, "created", 1, null, item, chatId);
    if (b.chat_id && (await chatSeed(db, chatId)).kind !== "agent")
      await db.query(
        "INSERT INTO chat_messages(task_id,kind,author_user_id,body,metadata) VALUES($1,'system',$2,'',$3::jsonb)",
        [chatId, ctx.userId, JSON.stringify({ event: "tracked", user_ids: [], by: ctx.userId })],
      );
    return { work_item: item, primary_chat_id: chatId, created: true };
  });
}
export async function getWorkItem(pool: PgPool, ctx: AuthContext, id: string) {
  const item = await loadWorkItem(pool, ctx, id);
  const links = await pool.query(
    `SELECT l.*,t.title,t.kind,t.last_activity_at,${chatVisibleToUserSql("t", "$2")} AS visible FROM work_item_chats l JOIN tasks t ON t.id=l.chat_id WHERE l.work_item_id=$1 AND l.unlinked_at IS NULL`,
    [id, ctx.userId],
  );
  const chats = links.rows.filter((r) => r.visible).map(({ visible: _visible, ...row }) => row);
  const events = await pool.query(
    "SELECT id,type,actor_user_id,version_after,created_at FROM work_item_events WHERE work_item_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50",
    [id],
  );
  return {
    work_item: item,
    chats,
    hidden_chats: { count: links.rows.length - chats.length },
    events_page: { events: events.rows, next_cursor: null },
  };
}
class StaleError extends WorkerError {
  constructor(
    private version: number,
    private changedBy: string | null,
  ) {
    super("Task changed since you opened it", "STALE_VERSION", 409);
  }
  override toJSON() {
    return { ...super.toJSON(), current_version: this.version, changed_by: this.changedBy };
  }
}
export async function patchWorkItem(pool: PgPool, ctx: AuthContext, id: string, raw: unknown) {
  const p = parseWorkItemPatch(raw);
  return transaction(pool, async (db) => {
    await db.query("SELECT id FROM work_items WHERE id=$1 FOR UPDATE", [id]);
    const old = await loadWorkItem(db, ctx, id, true);
    if (old.version !== p.version) {
      const last = (
        await db.query<{ actor_user_id: string | null }>(
          "SELECT actor_user_id FROM work_item_events WHERE work_item_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1",
          [id],
        )
      ).rows[0];
      throw new StaleError(old.version, last?.actor_user_id ?? null);
    }
    await validateAssignee(db, old.team_id, p.assignee);
    const next = { ...old, ...p };
    const a = p.assignee;
    const item = (
      await db.query<WorkItem>(
        `UPDATE work_items SET title=$2,description=$3,stage=$4,assignee_kind=$5,assignee_user_id=$6,agent_provider=$7,done_criteria=$8::jsonb,archived_at=CASE WHEN $9 THEN COALESCE(archived_at,clock_timestamp()) ELSE NULL END,completed_at=CASE WHEN $4='done' THEN COALESCE(completed_at,clock_timestamp()) ELSE NULL END,version=version+1,preferred_talent_id=$10 WHERE id=$1 RETURNING *`,
        [
          id,
          next.title,
          next.description,
          next.stage,
          a ? a.kind : old.assignee_kind,
          a ? (a.user_id ?? null) : old.assignee_user_id,
          a ? (a.provider ?? null) : old.agent_provider,
          JSON.stringify(next.done_criteria),
          p.archived ?? old.archived_at !== null,
          a ? (a.preferred_talent_id ?? null) : (old.preferred_talent_id ?? null),
        ],
      )
    ).rows[0];
    if (!item) throw new NotFoundError("work item", id);
    await itemEvent(
      db,
      id,
      ctx.userId,
      p.archived
        ? "archived"
        : p.stage
          ? "stage_changed"
          : a
            ? "assigned"
            : p.title
              ? "titled"
              : p.done_criteria
                ? "criteria_edited"
                : "commented",
      item.version,
      old,
      { ...item, manual_fields: [...(p.stage !== undefined ? ["stage"] : []), ...(a ? ["assignee"] : [])] },
    );
    // A person newly set as the assignee hears about it once the change committed (never the actor).
    const assigneeId = item.assignee_kind === "person" ? item.assignee_user_id : null;
    const chatId =
      assigneeId && assigneeId !== old.assignee_user_id && assigneeId !== ctx.userId
        ? (
            await db.query<{ chat_id: string }>(
              "SELECT chat_id FROM work_item_chats WHERE work_item_id=$1 AND role='primary' AND unlinked_at IS NULL LIMIT 1",
              [id],
            )
          ).rows[0]?.chat_id
        : undefined;
    return {
      work_item: item,
      ...(assigneeId && chatId
        ? { notify: { assignee_id: assigneeId, chat_id: chatId, title: item.title, version: item.version } }
        : {}),
    };
  });
}
export async function linkWorkItemChat(pool: PgPool, ctx: AuthContext, id: string, chatId: string) {
  return transaction(pool, async (db) => {
    await db.query("SELECT id FROM work_items WHERE id=$1 FOR UPDATE", [id]);
    const item = await loadWorkItem(db, ctx, id, true);
    const chat = await chatSeed(db, chatId);
    if (!(await canOpenChat(db, chat, ctx))) throw new ForbiddenError("Chat view access required");
    const link = await db.query(
      "INSERT INTO work_item_chats(work_item_id,chat_id,role,linked_via,linked_by) VALUES($1,$2,'related','manual',$3) ON CONFLICT DO NOTHING RETURNING *",
      [id, chatId, ctx.userId],
    );
    if (!link.rows[0]) throw new ConflictError("Chat is already linked");
    await itemEvent(db, id, ctx.userId, "chat_linked", item.version, null, null, chatId);
    return { link: link.rows[0] };
  });
}
export async function unlinkWorkItemChat(pool: PgPool, ctx: AuthContext, id: string, linkId: string) {
  return transaction(pool, async (db) => {
    await db.query("SELECT id FROM work_items WHERE id=$1 FOR UPDATE", [id]);
    const item = await loadWorkItem(db, ctx, id, true);
    const link = (
      await db.query<{ role: string; chat_id: string }>(
        "SELECT role,chat_id FROM work_item_chats WHERE id=$1 AND work_item_id=$2 AND unlinked_at IS NULL",
        [linkId, id],
      )
    ).rows[0];
    if (!link) throw new NotFoundError("link", linkId);
    if (link.role === "primary") throw new ConflictError("The primary chat must be retained");
    await db.query("UPDATE work_item_chats SET unlinked_at=clock_timestamp(),unlinked_by=$2 WHERE id=$1", [
      linkId,
      ctx.userId,
    ]);
    await itemEvent(db, id, ctx.userId, "chat_unlinked", item.version, null, null, link.chat_id);
  });
}
export async function getChatWorkItem(pool: PgPool, ctx: AuthContext, chatId: string) {
  const chat = await chatSeed(pool, chatId);
  if (!(await canOpenChat(pool, chat, ctx))) throw new ForbiddenError("Chat view access required");
  const item = (
    await pool.query<{ id: string; title: string; stage: string }>(
      "SELECT w.id,w.title,w.stage FROM work_items w JOIN work_item_chats l ON l.work_item_id=w.id AND l.role='primary' AND l.unlinked_at IS NULL WHERE l.chat_id=$1 AND w.archived_at IS NULL",
      [chatId],
    )
  ).rows[0];
  return item && (await canSeeWorkItem(pool, item, ctx)) ? item : null;
}
