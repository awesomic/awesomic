import { request } from "./client";
import { TaskFollowingSchema, type TaskHoldReason, TaskListSchema, TaskPinSchema, TaskSchema } from "./schemas";
import type { CreateTaskRequest, ServerTask, TaskPerson } from "./types";

/**
 * Wire query key that narrows `GET /tasks` to one project. Mirrors
 * `TASK_LIST_PROJECT_PARAM` in `worker-engine/src/api/routes/tasks.ts`; a
 * cross-boundary test pins the two to the same string.
 */
export const TASK_LIST_PROJECT_PARAM = "project";

export interface FetchTasksOptions {
  /** Explicit Tasks surface; omitted/default remains the chat feed. */
  view?: "tasks" | "chats";
  status?: string;
  creator?: string;
  scope?: "mine";
  /** One project's chats; narrows whatever view the caller already has. */
  project?: string;
  limit?: number;
  cursor?: string | null;
  /** Server-side match on the chat title or its message text (`?q=`). */
  search?: string;
}

export interface FetchTasksPage {
  tasks: ServerTask[];
  nextCursor: string | null;
  previewBackfillScheduled: number;
}

export interface TaskRunSummary {
  id: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  parentRunId: string | null;
}

export interface TaskDetail {
  id: string;
  createdBy: string | null;
  teamId: string | null;
  title: string | null;
  brief: string;
  role: string;
  status: string;
  /** "billing" when the first message waits On hold for a plan; Start task releases it. */
  holdReason?: TaskHoldReason | null;
  source?: "agent" | "human";
  createdAt: string;
  updatedAt: string;
  /** Populated post-migration 056 (FINAL-PLAN §2.3 #2). Legacy tasks → null until backfill. */
  projectId: string | null;
  runs: TaskRunSummary[];
  notificationFollowing?: boolean;
  externalOrigin?: { clientLabel: string } | null;
  /** Set when a person assigned this task to someone (`POST /teammate-tasks`). */
  assignedTo?: string | null;
  assignee?: TaskPerson | null;
  createdByUser?: TaskPerson | null;
}

export async function fetchTasks(
  statusOrOptions?: string | FetchTasksOptions,
  creator?: string,
): Promise<ServerTask[]> {
  const page = await fetchTaskPage(statusOrOptions, creator);
  return page.tasks;
}

export async function fetchTaskPage(
  statusOrOptions?: string | FetchTasksOptions,
  creator?: string,
): Promise<FetchTasksPage> {
  const options: FetchTasksOptions =
    typeof statusOrOptions === "object" && statusOrOptions !== null
      ? statusOrOptions
      : {
          ...(statusOrOptions ? { status: statusOrOptions } : {}),
          ...(creator ? { creator } : {}),
        };
  const qs = new URLSearchParams();
  if (options.view) qs.set("view", options.view);
  if (options.status) qs.set("status", options.status);
  if (options.creator) qs.set("creator", options.creator);
  if (options.scope) qs.set("scope", options.scope);
  if (options.project) qs.set(TASK_LIST_PROJECT_PARAM, options.project);
  if (typeof options.limit === "number") qs.set("limit", String(options.limit));
  if (options.cursor) qs.set("cursor", options.cursor);
  if (options.search) qs.set("q", options.search);
  const params = qs.toString() ? `?${qs.toString()}` : "";
  const data = await request<FetchTasksPage>(`/tasks${params}`, { schema: TaskListSchema });
  return {
    tasks: data.tasks,
    nextCursor: data.nextCursor ?? null,
    previewBackfillScheduled: data.previewBackfillScheduled ?? 0,
  };
}

export async function fetchTaskDetail(taskId: string): Promise<TaskDetail> {
  return request<TaskDetail>(`/tasks/${taskId}`);
}

/**
 * One attempt, no silent re-send: a slow create surfaces as one honest error
 * instead of minutes of spinner. The server replays the same draft for a
 * repeated `idempotencyKey`, so a user retry of one submit never adds a draft.
 */
export async function createTask(
  data: CreateTaskRequest,
  options: { idempotencyKey?: string } = {},
): Promise<ServerTask> {
  return request<ServerTask>("/tasks", {
    method: "POST",
    body: data as unknown as Record<string, unknown>,
    schema: TaskSchema,
    retry: false,
    ...(options.idempotencyKey ? { headers: { "Idempotency-Key": options.idempotencyKey } } : {}),
  });
}

export async function updateTaskApi(taskId: string, patch: { title?: string }): Promise<ServerTask> {
  return request<ServerTask>(`/tasks/${taskId}`, {
    method: "PATCH",
    body: patch,
    schema: TaskSchema,
  });
}

/**
 * Moves a task a person owns between Done (`completed`) and Active (`review`): the
 * assigned task's "Mark done" and "Reopen".
 */
export async function updateTaskStatusApi(taskId: string, status: "completed" | "review"): Promise<ServerTask> {
  return request<ServerTask>(`/tasks/${taskId}`, {
    method: "PATCH",
    body: { status },
    schema: TaskSchema,
  });
}

export async function deleteTask(taskId: string): Promise<void> {
  await request(`/tasks/${taskId}`, { method: "DELETE" });
}

export async function duplicateTask(taskId: string): Promise<ServerTask> {
  return request<ServerTask>(`/tasks/${taskId}/duplicate`, {
    method: "POST",
    schema: TaskSchema,
  });
}

export async function setTaskNotificationFollowing(
  taskId: string,
  following: boolean,
): Promise<{ following: boolean }> {
  return request<{ following: boolean }>(`/tasks/${taskId}/notification-follow`, {
    method: "PUT",
    body: { following },
    schema: TaskFollowingSchema,
  });
}

/** Stars or unstars a chat for the signed-in person only. */
export async function setTaskPinned(taskId: string, pinned: boolean): Promise<{ pinned: boolean }> {
  return request<{ pinned: boolean }>(`/tasks/${encodeURIComponent(taskId)}/pin`, {
    method: "PUT",
    body: { pinned },
    schema: TaskPinSchema,
  });
}

/** Archives a chat for everyone who can see it, on every device. */
export async function archiveTask(taskId: string): Promise<void> {
  await request(`/tasks/${encodeURIComponent(taskId)}/archive`, { method: "POST" });
}

/** Restores an archived chat. */
export async function unarchiveTask(taskId: string): Promise<void> {
  await request(`/tasks/${encodeURIComponent(taskId)}/archive`, { method: "DELETE" });
}

/** Recents Tasks and project Tasks use the work-item projection when enabled. */
export function fetchWorkItemTaskPage(options: Omit<FetchTasksOptions, "view"> = {}): Promise<FetchTasksPage> {
  return fetchTaskPage({ ...options, view: "tasks" });
}
