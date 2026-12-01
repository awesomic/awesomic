import type Redis from "ioredis";
import { type AuthContext, type AuthHandler, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { withChatV1Flag } from "@/chat/chat-v1-route-gate.ts";
import { canOpenChat } from "@/projects/chat-access.ts";
import { ForbiddenError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { createWorkItemChangedPublisher } from "@/tasks/work-item-changed-publisher.ts";
import { startWorkItem, type WorkItemStartDeps } from "@/tasks/work-item-start.ts";
import {
  chatSeed,
  createWorkItem,
  getChatWorkItem,
  getWorkItem,
  linkWorkItemChat,
  loadWorkItem,
  patchWorkItem,
  projectEdit,
  record,
  resolveWorkItemCreateProject,
  unlinkWorkItemChat,
} from "@/tasks/work-items.ts";
export interface WorkItemRouteDeps {
  redis?: Pick<Redis, "publish">;
  pool: WorkItemStartDeps["pool"];
  agentSessionStore?: WorkItemStartDeps["store"];
  agentMessageQueue?: WorkItemStartDeps["queue"];
  chatEventBus?: WorkItemStartDeps["bus"];
  billingService?: WorkItemStartDeps["billingService"];
  taskAssignmentNotifier?: WorkItemStartDeps["taskAssignmentNotifier"];
  onWorkItemChanged?: WorkItemStartDeps["onWorkItemChanged"];
}
export function createWorkItemRouteEntries(deps: WorkItemRouteDeps): RouteEntry<AuthContext>[] {
  const { pool } = deps;
  const onWorkItemChanged =
    deps.onWorkItemChanged ?? (deps.redis ? createWorkItemChangedPublisher(pool, deps.redis) : undefined);
  const start = (ctx: AuthContext, id: string, body: unknown) => {
    if (!deps.agentSessionStore || !deps.agentMessageQueue || !deps.chatEventBus)
      throw new WorkerError("Agent service is unavailable", "AGENT_UNAVAILABLE", 503);
    return startWorkItem(
      {
        ...deps,
        ...(onWorkItemChanged ? { onWorkItemChanged } : {}),
        store: deps.agentSessionStore,
        queue: deps.agentMessageQueue,
        bus: deps.chatEventBus,
      },
      ctx,
      id,
      body,
    );
  };
  const log = createLogger("work-items");
  // Effects run after the service transaction, through the shared per-user stream.
  const changed = (id: string, op: "created" | "updated" | "deleted") => {
    if (onWorkItemChanged)
      void Promise.resolve()
        .then(() => onWorkItemChanged(id, op))
        .catch((error) => log.warn("work item hint failed", { work_item_id: id, error: String(error) }));
  };
  const { withAuth } = createAuthMiddleware(pool);
  const route = (
    id: string,
    method: RouteEntry["method"],
    path: string,
    run: (r: Request, c: AuthContext, p: Record<string, string>) => Promise<Response>,
  ): RouteEntry<AuthContext> => ({
    id,
    method,
    path,
    access: "auth",
    handler: (req, rc) => {
      const handler: AuthHandler = (r, c) => run(r, c, rc.params);
      return withErrorHandler(
        withAuth(
          withChatV1Flag(pool, handler, async (r, c) => {
            if (rc.params.itemId) return (await loadWorkItem(pool, c, rc.params.itemId)).team_id;
            if (rc.params.chatId) {
              const chat = await chatSeed(pool, rc.params.chatId);
              if (!(await canOpenChat(pool, chat, c))) throw new ForbiddenError("Chat view access required");
              return chat.teamId ?? c.teamId;
            }
            const b = record(await readJsonBody(r.clone()));
            const projectId = await resolveWorkItemCreateProject(pool, c, b);
            await projectEdit(pool, c, projectId);
            return (
              (await pool.query<{ team_id: string }>("SELECT team_id FROM projects WHERE id=$1", [projectId])).rows[0]
                ?.team_id ?? null
            );
          }),
        ),
      )(req);
    },
  });
  const param = (p: Record<string, string>, key: string) => {
    const value = p[key];
    if (!value) throw new ValidationError(`Missing ${key}`);
    return value;
  };
  return [
    route("work-items.create", "POST", "/work-items", async (r, c) => {
      const b = record(await readJsonBody(r));
      if (b.start !== undefined && typeof b.start !== "boolean") throw new ValidationError("start must be boolean");
      const result = await createWorkItem(pool, c, b);
      if (result.created) changed(result.work_item.id, "created");
      const started = b.start === true ? await start(c, result.work_item.id, b) : undefined;
      return jsonResponse({ ...result, ...(started ? { started } : {}) }, result.created ? 201 : 200);
    }),
    route("work-items.get", "GET", "/work-items/:itemId(uuid)", async (_r, c, p) =>
      jsonResponse(await getWorkItem(pool, c, param(p, "itemId"))),
    ),
    route("work-items.patch", "PATCH", "/work-items/:itemId(uuid)", async (r, c, p) => {
      const { notify, ...result } = await patchWorkItem(pool, c, param(p, "itemId"), await readJsonBody(r));
      changed(result.work_item.id, "updated");
      // Same "assigned you a task" push the teammate-task flow sends; it schedules itself and never fails the request.
      if (notify)
        deps.taskAssignmentNotifier?.notifyTaskAssigned({
          taskId: notify.chat_id,
          assigneeId: notify.assignee_id,
          creatorName: c.name,
          taskTitle: notify.title,
          assignmentVersion: notify.version,
        });
      return jsonResponse(result);
    }),
    route("work-items.start", "POST", "/work-items/:itemId(uuid)/start", async (r, c, p) => {
      const result = await start(c, param(p, "itemId"), await readJsonBody(r));
      changed(param(p, "itemId"), "updated");
      return jsonResponse(result);
    }),
    route("work-items.link", "POST", "/work-items/:itemId(uuid)/chats", async (r, c, p) => {
      const b = record(await readJsonBody(r));
      if (typeof b.chat_id !== "string" || !isValidUUID(b.chat_id) || b.role !== "related")
        throw new ValidationError("chat_id and related role required");
      const result = await linkWorkItemChat(pool, c, param(p, "itemId"), b.chat_id);
      changed(param(p, "itemId"), "updated");
      return jsonResponse(result, 201);
    }),
    route("work-items.unlink", "DELETE", "/work-items/:itemId(uuid)/chats/:linkId(uuid)", async (_r, c, p) => {
      await unlinkWorkItemChat(pool, c, param(p, "itemId"), param(p, "linkId"));
      changed(param(p, "itemId"), "updated");
      return new Response(null, { status: 204 });
    }),
    route("work-items.chat", "GET", "/chats/:chatId(uuid)/task", async (_r, c, p) =>
      jsonResponse(await getChatWorkItem(pool, c, param(p, "chatId"))),
    ),
  ];
}
