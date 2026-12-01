import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import { type SubmitAgentTurnDeps, submitAgentTurnCore } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { authorFromContext } from "@/api/routes/agent-message.ts";
import { startTeammateTask } from "@/api/routes/teammate-task.ts";
import type { TaskAssignmentNotifier } from "@/push/task-assignment-notifier.ts";
import { ConflictError, ValidationError, WorkerError } from "@/shared/errors.ts";
import type { WorkItem } from "@/shared/types/chat-v1.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { itemEvent, loadWorkItem, parseAssignee, record, transaction } from "./work-items.ts";
export interface WorkItemStartDeps extends SubmitAgentTurnDeps {
  onWorkItemChanged?: (id: string, operation: "created" | "updated" | "deleted") => Promise<void>;
  taskAssignmentNotifier?: Pick<TaskAssignmentNotifier, "notifyTaskAssigned">;
}
class TalentBriefError extends WorkerError {
  constructor() {
    super("Use the existing talent brief", "TALENT_BRIEF_REQUIRED", 409);
  }
  override toJSON() {
    return { ...super.toJSON(), use: "talent_brief" };
  }
}
export async function startWorkItem(
  deps: WorkItemStartDeps,
  ctx: AuthContext,
  id: string,
  raw: unknown,
  submit = submitAgentTurnCore,
) {
  const body = record(raw);
  const item = await loadWorkItem(deps.pool, ctx, id, true);
  if (item.archived_at) throw new ConflictError("Archived tasks cannot be started");
  const a =
    body.assignee === undefined
      ? {
          kind: item.assignee_kind,
          user_id: item.assignee_user_id ?? undefined,
          provider: item.agent_provider ?? undefined,
        }
      : parseAssignee(body.assignee);
  if (a.kind === "talent" || a.kind === "match") throw new TalentBriefError();
  if (a.kind !== "agent" && a.kind !== "person") throw new ValidationError("Choose an assignee before starting");
  const link = (
    await deps.pool.query<{ chat_id: string; kind: string; status: string }>(
      "SELECT l.chat_id,t.kind,t.status FROM work_item_chats l JOIN tasks t ON t.id=l.chat_id WHERE l.work_item_id=$1 AND l.role='primary' AND l.unlinked_at IS NULL",
      [id],
    )
  ).rows[0];
  if (!link || link.kind !== "agent") throw new ConflictError("Start is available for an agent primary chat");
  const prompt = item.description?.trim() || item.title;
  if (a.kind === "person") {
    const started = await transaction(deps.pool, async (db) => {
      // Match every legacy mutation's task -> work item lock order.
      await db.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [link.chat_id]);
      await db.query("SELECT id FROM work_items WHERE id=$1 FOR UPDATE", [id]);
      const current = await loadWorkItem(db, ctx, id, true);
      if (current.archived_at) throw new ConflictError("Archived tasks cannot be started");
      const result = await startTeammateTask(
        db,
        ctx,
        {
          projectId: current.project_id,
          assigneeId: a.user_id as string,
          body: current.description?.trim() || current.title,
          addToProject: body.add_to_project === true,
        },
        link.chat_id,
      );
      // The assignment this Start belongs to: the version a menu change already notified this person at,
      // so the push key is the one that change used and they are told once. Otherwise Start's own version.
      const prior = (
        await db.query<{ version_after: number; assignee: string | null }>(
          "SELECT version_after, after->>'assignee_user_id' AS assignee FROM work_item_events WHERE work_item_id=$1 AND type='assigned' ORDER BY version_after DESC LIMIT 1",
          [id],
        )
      ).rows[0];
      let assignmentVersion = prior && prior.assignee === a.user_id ? prior.version_after : undefined;
      if (result.status === 201) {
        const changed = (
          await db.query<WorkItem>("UPDATE work_items SET version=version+1 WHERE id=$1 RETURNING *", [id])
        ).rows[0];
        if (changed) {
          await itemEvent(db, id, ctx.userId, "assigned", changed.version, current, changed, link.chat_id);
          assignmentVersion ??= changed.version;
        }
      }
      return { ...result, assignmentVersion };
    });
    if (started.notify)
      deps.taskAssignmentNotifier?.notifyTaskAssigned({
        taskId: started.task_id,
        assigneeId: started.notify.assignee_id,
        creatorName: ctx.name,
        taskTitle: started.notify.task_title,
        ...(started.assignmentVersion === undefined ? {} : { assignmentVersion: started.assignmentVersion }),
      });
    return { chat_id: link.chat_id, session_id: started.session_id, queued: false };
  }
  const provider = (a.provider ?? "claude") as AgentProviderId;
  // Admission is the production path, including quota, model policy, credentials and queue.
  const result = await submit(deps, {
    ctx,
    taskId: link.chat_id,
    content: prompt,
    provider,
    model: DEFAULT_MODEL_BY_PROVIDER[provider],
    idempotencyKey: `work-item-start:${id}`,
    author: authorFromContext(ctx),
    skillIds: [],
    skillPlacements: [],
    appIds: [],
    attachments: [],
  });
  if (result.kind !== "accepted" && result.kind !== "replay") {
    if (result.kind === "held") throw new WorkerError("A plan is required", "BILLING_QUOTA_EXCEEDED", 402);
    throw result.error;
  }
  await transaction(deps.pool, async (db) => {
    await db.query("SELECT id FROM work_items WHERE id=$1 FOR UPDATE", [id]);
    const previous = await loadWorkItem(db, ctx, id);
    const changed = (
      await db.query<WorkItem>(
        `UPDATE work_items SET assignee_kind='agent',assignee_user_id=NULL,agent_provider=$2,
       version=version+1
       WHERE id=$1 AND archived_at IS NULL AND ((assignee_kind,assignee_user_id,agent_provider) IS DISTINCT FROM ('agent',NULL::uuid,$2::text)) RETURNING *`,
        [id, provider],
      )
    ).rows[0];
    if (changed)
      await itemEvent(
        db,
        id,
        ctx.userId,
        previous.assignee_kind !== changed.assignee_kind || previous.agent_provider !== changed.agent_provider
          ? "assigned"
          : "stage_changed",
        changed.version,
        previous,
        changed,
        link.chat_id,
      );
  });
  return { chat_id: link.chat_id, session_id: result.sessionId, turn_id: result.messageId, queued: result.queued };
}
