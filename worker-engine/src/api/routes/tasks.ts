/**
 * CRUD endpoints for tasks.
 *
 * POST   /tasks      — create task
 * GET    /tasks      — list all tasks (optional ?status=draft,running filter)
 * GET    /tasks/:id  — get task detail with all runs
 * PATCH  /tasks/:id  — update task (title/brief/status)
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { duplicateTask } from "@/agent/duplicate-task.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { billingHoldConflict } from "@/agent/task-billing-hold.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { optionalIdempotencyKey } from "@/api/middleware/idempotency.ts";
import { requireTeammateOrTaskEditor } from "@/api/middleware/require-owner.ts";
import {
  deleteTaskResources,
  resolveTaskDeleteDeps,
  retryStagedTaskDeletion,
  type TaskDeleteDeps,
} from "@/api/routes/task-delete.ts";
import { createTaskPreviewBackfillDeps, scheduleTaskPreviewBackfills } from "@/api/routes/task-preview-backfill.ts";
import { type TaskStatus, type TaskStore, withoutPreviewBookkeeping } from "@/api/task-db.ts";
import { jsonResponse } from "@/api/utils.ts";
import { refuseCanary } from "@/auth/canary.ts";
import { isChatV1Enabled } from "@/chat/chat-v1-flag.ts";
import type { PgPool } from "@/db/pool.ts";
import { EFFECTIVE_TEAM_FEATURE_FLAGS_SQL } from "@/marketplace/human-match-flag.ts";
import { createHumanTaskRename, type RenameHumanTask } from "@/marketplace/human-task-rename.ts";
import { loadTaskFollowingById } from "@/notifications/task-followers.ts";
import {
  accessRoleAllows,
  authorizeTaskAccess,
  loadChatParticipantSummaries,
  resolveProjectAccess,
} from "@/projects/collaboration.ts";
import { chatMentionsToPlainText } from "@/shared/chat-mentions.ts";
import {
  ARTIFACT_PATHS,
  ConflictError,
  ForbiddenError,
  isValidUUID,
  NotFoundError,
  ValidationError,
} from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { loadPinnedTaskIds } from "@/tasks/chat-pins.ts";
import { TaskResourceCleanupIncompleteError } from "@/tasks/resource-cleanup-authority.ts";
import { listWorkItemTaskCards } from "@/tasks/work-item-task-list.ts";

export type { TaskDeleteDeps } from "@/api/routes/task-delete.ts";

const log = createLogger("tasks");

/** Base directory for artifacts */
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

const VALID_TASK_STATUSES: ReadonlySet<string> = new Set(["draft", "running", "review", "completed", "failed"]);
/**
 * Statuses a list may filter by: every stored value. `on_hold` is readable here but not
 * writable through PATCH, because only the My Tasks move route (`agent-task-move.ts`) writes it.
 */
const VALID_TASK_LIST_STATUSES: ReadonlySet<string> = new Set([...VALID_TASK_STATUSES, "on_hold"]);
const VALID_TASK_LIST_SCOPES: ReadonlySet<string> = new Set(["mine"]);
const DERIVED_TASK_TITLE_MAX_CHARS = 72;
const MAX_TASK_LIST_LIMIT = 200;
/** Recents search: long enough for a pasted phrase, short enough to keep the pattern cheap. */
const MAX_TASK_LIST_SEARCH_CHARS = 200;
/** One character matches nearly every chat and costs a scan of all their text. */
const MIN_TASK_LIST_SEARCH_CHARS = 2;
/**
 * Wire query key that narrows `GET /tasks` to one project. The UI mirrors it as
 * `TASK_LIST_PROJECT_PARAM` in `ui/src/api/tasks.ts`, and a cross-boundary test
 * there reads this literal so a rename on one side cannot silently turn a
 * project refresh into a team-wide list.
 */
export const TASK_LIST_PROJECT_PARAM = "project";
const DEFAULT_TASK_LIST_LIMIT = MAX_TASK_LIST_LIMIT;

export function deriveTaskTitleFromBrief(brief: string): string | null {
  const text = chatMentionsToPlainText(brief).replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (text.length <= DERIVED_TASK_TITLE_MAX_CHARS) return text;
  return `${text.slice(0, DERIVED_TASK_TITLE_MAX_CHARS - 3).trimEnd()}...`;
}

interface TaskListCursor {
  lastActivityAt: Date;
  id: string;
}

export function encodeTaskListCursor(task: { id: string; last_activity_at: Date }): string {
  return Buffer.from(
    JSON.stringify({
      lastActivityAt: task.last_activity_at.toISOString(),
      id: task.id,
    }),
    "utf8",
  ).toString("base64url");
}

function parseTaskListLimit(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TASK_LIST_LIMIT) {
    throw new ValidationError(`limit must be an integer between 1 and ${MAX_TASK_LIST_LIMIT}`, {
      limit: `got "${raw}"`,
    });
  }
  return parsed;
}

/** `?q=` — a case-insensitive substring of the chat title or its message text. Blank means no search. */
function parseTaskListSearch(raw: string | null): string | undefined {
  const query = raw?.trim() ?? "";
  if (query.length === 0) return undefined;
  if (query.length > MAX_TASK_LIST_SEARCH_CHARS) {
    throw new ValidationError(`q must be at most ${MAX_TASK_LIST_SEARCH_CHARS} characters`, {
      q: `got ${query.length} characters`,
    });
  }
  if (query.length < MIN_TASK_LIST_SEARCH_CHARS) {
    throw new ValidationError(`q must be at least ${MIN_TASK_LIST_SEARCH_CHARS} characters`, {
      q: `got ${query.length} characters`,
    });
  }
  return query;
}

function parseTaskListCursor(raw: string | null): TaskListCursor | undefined {
  if (!raw) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ValidationError("cursor must be a valid task list cursor", {
      cursor: "invalid encoding",
    });
  }
  if (!decoded || typeof decoded !== "object") {
    throw new ValidationError("cursor must be a valid task list cursor", {
      cursor: "invalid shape",
    });
  }
  const obj = decoded as Record<string, unknown>;
  const lastActivityAtRaw = obj.lastActivityAt;
  const id = obj.id;
  if (typeof lastActivityAtRaw !== "string" || typeof id !== "string" || !isValidUUID(id)) {
    throw new ValidationError("cursor must be a valid task list cursor", {
      cursor: "invalid shape",
    });
  }
  const lastActivityAt = new Date(lastActivityAtRaw);
  if (!Number.isFinite(lastActivityAt.getTime())) {
    throw new ValidationError("cursor must be a valid task list cursor", {
      cursor: "invalid timestamp",
    });
  }
  return { lastActivityAt, id };
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

export interface CreateTaskBody {
  title: string | null;
  brief: string;
  projectId: string | null;
}

export function validateCreateBody(body: unknown): CreateTaskBody {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }
  const obj = body as Record<string, unknown>;

  let title: string | null = null;
  if (obj.title !== undefined && obj.title !== null) {
    if (typeof obj.title !== "string") {
      throw new ValidationError("title must be a string when provided", {
        title: "must be a string",
      });
    }
    const trimmed = obj.title.trim();
    title = trimmed === "" ? null : trimmed;
  }

  let brief = "";
  if (obj.brief !== undefined && obj.brief !== null) {
    if (typeof obj.brief !== "string") {
      throw new ValidationError("brief must be a string when provided", {
        brief: "must be a string",
      });
    }
    brief = obj.brief;
  }

  // project_id is optional. Null or omitted → task lands in the team's
  // auto-Inbox. When provided, it must be a UUID string. Wire format is
  // snake_case (`camelToSnake` converts the UI's `projectId`). Both keys
  // are accepted so direct curl calls from docs / tests work too.
  const projectIdRaw = obj.project_id ?? obj.projectId;
  let projectId: string | null = null;
  if (projectIdRaw !== undefined && projectIdRaw !== null) {
    if (typeof projectIdRaw !== "string" || !isValidUUID(projectIdRaw)) {
      throw new ValidationError("project_id must be a valid UUID when provided", {
        project_id: "must be a valid UUID",
      });
    }
    projectId = projectIdRaw;
  }

  return { title: title ?? deriveTaskTitleFromBrief(brief), brief, projectId };
}

/**
 * The `?status=` filter of the task list. Every stored status is readable, `on_hold` included,
 * so a client can filter the parked tasks it already knows about. Writing `on_hold` stays out of
 * reach of PATCH — only the My Tasks move route writes it.
 */
export function parseTaskListStatusFilter(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  const statuses = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of statuses) {
    if (!VALID_TASK_LIST_STATUSES.has(s)) {
      throw new ValidationError(
        `Invalid status filter: "${s}". Must be one of: ${[...VALID_TASK_LIST_STATUSES].join(", ")}`,
      );
    }
  }
  return statuses;
}

interface UpdateTaskBody {
  title?: string;
  status?: TaskStatus;
}

export function validateUpdateBody(body: unknown): UpdateTaskBody {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }
  const obj = body as Record<string, unknown>;
  const result: UpdateTaskBody = {};

  if (obj.title !== undefined) {
    if (typeof obj.title !== "string" || obj.title.trim() === "") {
      throw new ValidationError("title must be a non-empty string", {
        title: "must be a non-empty string",
      });
    }
    result.title = (obj.title as string).trim();
  }

  if (obj.status !== undefined) {
    if (typeof obj.status !== "string" || !VALID_TASK_STATUSES.has(obj.status)) {
      throw new ValidationError(`status must be one of: ${[...VALID_TASK_STATUSES].join(", ")}`, {
        status: `got "${String(obj.status)}"`,
      });
    }
    result.status = obj.status as TaskStatus;
  }

  if (result.title === undefined && result.status === undefined) {
    throw new ValidationError("At least one of title or status must be provided");
  }

  return result;
}

/**
 * One stable task id per (caller, Idempotency-Key): every HTTP retry of one
 * "new chat" submit lands on the same draft instead of inserting another.
 */
export function deriveTaskCreateId(userId: string, idempotencyKey: string): string {
  const bytes = createHash("sha256").update("task_create:").update(userId).update(":").update(idempotencyKey).digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

export function createTasksHandlers(
  taskStore: TaskStore,
  pool: PgPool,
  deleteOverrides: TaskDeleteDeps = {},
  options: {
    /** A Talent task's rename; without a Marketplace a sent one is refused rather than kept locally. */
    renameHumanTask?: RenameHumanTask;
    /** Wake an authorized chat's existing project computer without delaying the read. */
    wakeProjectRuntime?: (projectId: string) => void;
  } = {},
) {
  const deleteDeps = resolveTaskDeleteDeps(deleteOverrides);
  const renameHumanTask = options.renameHumanTask ?? createHumanTaskRename({ pool, integration: undefined });
  const taskPreviewBackfillDeps = createTaskPreviewBackfillDeps(pool);
  async function handleCreateTask(req: Request, ctx: AuthContext): Promise<Response> {
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }

    const body = validateCreateBody(rawBody);

    // When a projectId is supplied, verify it belongs to the caller's team,
    // is still active, AND the caller actually has access (collaborator /
    // visibility / default_access) — not just team membership. Codex
    // round-32 (2026-04-23): the earlier same-team check let any teammate
    // bind a task (and the run's project context + MCP file reads that
    // follow) to a PRIVATE project they aren't a collaborator on.
    let projectTeamId: string | null = null;
    if (body.projectId) {
      // A caller with no team cannot hold any project, so shortcut to
      // 404 instead of skipping the authz check (Codex /review round-37
      // — 2026-04-23: the earlier `&& ctx.teamId` gate let a no-team
      // caller persist an arbitrary project_id).
      if (!ctx.teamId) {
        throw new NotFoundError("project", "not_found");
      }
      const access = await resolveProjectAccess(pool, body.projectId, ctx);
      if (!access || access.role === "none") {
        // Use 404 (not 400) per the repo's "no existence leak" rule —
        // a denied project and a missing project must be indistinguish-
        // able to the client (Codex /review round-37).
        throw new NotFoundError("project", "not_found");
      }
      // A chat is billed to the project's team, so starting one takes edit rights.
      if (!accessRoleAllows(access.role, "edit")) throw new ForbiddenError("You can only view this project");
      projectTeamId = access.teamId;
    }

    // A chat belongs to its project's team (who pays for and sees it), even
    // when a collaborator from another team creates it.
    const idempotencyKey = optionalIdempotencyKey(req);
    const { task, replayed } = await taskStore.createForRequest({
      id: idempotencyKey ? deriveTaskCreateId(ctx.userId, idempotencyKey) : crypto.randomUUID(),
      title: body.title,
      description: body.brief,
      teamId: projectTeamId ?? ctx.teamId ?? undefined,
      createdBy: ctx.userId,
      projectId: body.projectId ?? undefined,
    });
    if (replayed && (task.created_by !== ctx.userId || task.project_id !== (body.projectId ?? null))) {
      throw new ConflictError("Idempotency-Key was already used for a different chat");
    }

    // Brief is echoed on the response but not persisted into task_messages here.
    // In v2, `/agent/message` is the single writer for user-visible chat rows.
    if (body.brief.trim().length > 0) {
      task.brief = body.brief;
    }

    return jsonResponse(task, 201);
  }

  /**
   * GET /tasks
   * Optional query params: ?status=draft,running, ?q=<title or message text>
   */
  async function handleListTasks(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const statusParam = url.searchParams.get("status");
    const scopeParam = url.searchParams.get("scope");
    const limit = parseTaskListLimit(url.searchParams.get("limit")) ?? DEFAULT_TASK_LIST_LIMIT;
    const cursor = parseTaskListCursor(url.searchParams.get("cursor"));
    const search = parseTaskListSearch(url.searchParams.get("q"));

    let filter:
      | {
          status?: string[];
          teamId?: string;
          createdBy?: string;
          orCreatedBy?: string;
          ownedBy?: string;
          orFollowedBy?: string;
          projectId?: string;
          limit?: number;
          cursor?: TaskListCursor;
          search?: string;
          hideUnfollowedBy?: string;
          viewer?: {
            userId: string | null;
            userRole: string;
            teamId: string | null;
            teamRole: string | null;
          };
        }
      | undefined = {};
    filter.limit = limit + 1;
    if (cursor) filter.cursor = cursor;
    if (search) filter.search = search;
    if (scopeParam && !VALID_TASK_LIST_SCOPES.has(scopeParam)) {
      throw new ValidationError(`Invalid task scope: "${scopeParam}". Must be one of: mine`, {
        scope: `got "${scopeParam}"`,
      });
    }

    if (statusParam) {
      const statuses = parseTaskListStatusFilter(statusParam);
      if (statuses) filter = { ...filter, status: statuses };
    }

    const creatorParam = url.searchParams.get("creator");
    if (creatorParam && !isValidUUID(creatorParam)) {
      throw new ValidationError("creator must be a valid UUID", { creator: "must be a valid UUID" });
    }

    // Every own-chats list also carries the viewer predicate: a chat in a project
    // lists only while its creator still holds a role there, as opening it requires.
    const viewer = { userId: ctx.userId, userRole: ctx.userRole, teamId: ctx.teamId, teamRole: ctx.teamRole };
    if (scopeParam === "mine") {
      // "My chats": the ones I started, the ones assigned to me (an assigned task belongs to
      // its assignee as much as to its creator), and the ones I follow (I wrote in them, was
      // tagged, or chose Follow), so a mention reaches my list. `creator=<my id>` narrows it to
      // the ones I started, the exact "has this user started a chat?" read the landing and
      // Recents need.
      filter =
        ctx.userId && creatorParam === ctx.userId
          ? { ...filter, createdBy: ctx.userId, viewer }
          : { ...filter, ownedBy: ctx.userId, orFollowedBy: ctx.userId, viewer };
    } else if (ctx.userId) {
      if (ctx.userRole === "admin" && creatorParam) {
        // Admin cross-user lookup: any author's chats, across teams.
        filter = { ...filter, createdBy: creatorParam };
      } else if (ctx.teamId) {
        // Default view, admins included: tasks in the current team OR
        // authored by the user. An unscoped admin default used to read every
        // chat in the database on each Recents refresh.
        // The OR-leg keeps tasks visible after the 2026-05-06 personal-team
        // fallback moved teamless users into a fresh personal team — without
        // it, anything they had created in their previous team silently
        // disappears from the sidebar even though the rows and artifacts
        // still exist. The viewer predicate then removes private-project tasks
        // that the caller cannot view under the project access model.
        filter = { ...filter, teamId: ctx.teamId, orCreatedBy: ctx.userId, viewer };
        // Recents' per-teammate filter. It narrows the same team view rather
        // than widening it, so the team and viewer predicates still decide
        // what the caller may see; the page just stops carrying everyone
        // else's chats. Filtering on the client instead left a busy team's
        // first pages empty for anyone who writes less often than the rest.
        if (creatorParam) filter = { ...filter, createdBy: creatorParam };
      } else {
        filter = { ...filter, createdBy: ctx.userId, viewer };
      }
    }

    // One project's chats, for the project page and its chats panel. It narrows
    // whatever view the branches above chose, so the team and viewer
    // predicates still decide what the caller may see.
    const projectParam = url.searchParams.get(TASK_LIST_PROJECT_PARAM);
    if (projectParam) {
      if (!isValidUUID(projectParam)) {
        throw new ValidationError("project must be a valid UUID", { project: "must be a valid UUID" });
      }
      filter = { ...filter, projectId: projectParam };
    }

    // The default chat feed (Recents, including its per-teammate filter) leaves
    // out chats the caller explicitly unfollowed, including their own: an
    // explicit unfollow is the user's "hide this" signal, and later activity
    // must not pull it back to the top. A project's chat list, `scope=mine`, a
    // search and an admin's cross-user lookup still find it.
    const adminCreatorLookup = ctx.userRole === "admin" && Boolean(creatorParam);
    if (ctx.userId && scopeParam !== "mine" && !adminCreatorLookup && !projectParam && !search) {
      filter = { ...filter, hideUnfollowedBy: ctx.userId };
    }

    const listView = url.searchParams.get("view");
    if (listView && listView !== "tasks" && listView !== "chats")
      throw new ValidationError("view must be tasks or chats");
    // Explicit task surfaces switch independently; sidebar/project Chats/search stay legacy.
    if (listView === "tasks" && ctx.teamId) {
      const team = await pool.query<{ feature_flags: unknown }>(
        `SELECT ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags FROM teams WHERE id=$1`,
        [ctx.teamId],
      );
      if (isChatV1Enabled(team.rows[0]?.feature_flags)) {
        const cards = await listWorkItemTaskCards(pool, ctx, {
          limit: limit + 1,
          projectId: projectParam ?? undefined,
          createdBy: creatorParam ?? undefined,
          mine: scopeParam === "mine",
          status: filter.status,
          search,
          cursor,
        });
        const page = cards.slice(0, limit);
        const last = page.at(-1);
        return jsonResponse({
          tasks: page,
          next_cursor: cards.length > limit && last ? encodeTaskListCursor(last) : null,
          preview_backfill_scheduled: 0,
        });
      }
    }

    const tasks = await taskStore.list({ ...filter, readerId: ctx.userId });
    const pageTasks = tasks.slice(0, limit);
    const lastPageTask = pageTasks.at(-1);
    const nextCursor = tasks.length > limit && lastPageTask ? encodeTaskListCursor(lastPageTask) : null;
    // Deliberately do not await: preview capture is a non-essential background
    // enhancement and the list must return its stale/last-good URL immediately.
    const previewBackfillScheduled = scheduleTaskPreviewBackfills(pageTasks, taskPreviewBackfillDeps);
    const taskIds = pageTasks.map((task) => task.id);
    const [participantsByTask, followingByTask, pinnedTaskIds] = await Promise.all([
      loadChatParticipantSummaries(pool, taskIds, ctx.userId),
      loadTaskFollowingById(pool, taskIds, ctx.userId),
      loadPinnedTaskIds(pool, taskIds, ctx.userId),
    ]);
    const tasksWithParticipants = pageTasks.map((task) => ({
      ...withoutPreviewBookkeeping(task),
      participants: participantsByTask.get(task.id) ?? [],
      notification_following: followingByTask.get(task.id) === true,
      pinned: pinnedTaskIds.has(task.id),
    }));
    return jsonResponse({
      tasks: tasksWithParticipants,
      next_cursor: nextCursor,
      preview_backfill_scheduled: previewBackfillScheduled,
    });
  }

  /**
   * GET /tasks/:id
   */
  async function handleGetTask(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) {
      throw new ValidationError("task_id must be a valid UUID", {
        task_id: "must be a valid UUID",
      });
    }

    const task = await taskStore.getById(taskId);
    if (!task) {
      throw new NotFoundError("Task", taskId);
    }

    // Reading a task (incl. its brief) is a VIEW on the project model (§37):
    // owner / collaborator / team-visible / admin only — not any teammate.
    const canView = await authorizeTaskAccess(
      pool,
      { id: task.id, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
      ctx,
      "view",
    );
    if (!canView) throw new ForbiddenError("You do not have access to this task");
    if (task.project_id) options.wakeProjectRuntime?.(task.project_id);

    const following = await loadTaskFollowingById(pool, [taskId], ctx.userId);
    return jsonResponse({ ...task, notification_following: following.get(taskId) === true });
  }

  /**
   * PATCH /tasks/:id
   */
  async function handleUpdateTask(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) {
      throw new ValidationError("task_id must be a valid UUID", {
        task_id: "must be a valid UUID",
      });
    }

    const existingTask = await taskStore.getById(taskId);
    if (!existingTask) {
      throw new NotFoundError("Task", taskId);
    }

    await requireTeammateOrTaskEditor(pool, existingTask, ctx, "You do not have access to this task");

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }

    const body = validateUpdateBody(rawBody);
    // A task waiting for a plan stays On hold until "Start task" runs it.
    if (body.status !== undefined && existingTask.hold_reason !== null) throw billingHoldConflict();
    // A Talent task's title has one owner (the Marketplace once it's sent), so its rename never
    // writes the row directly: that copy is the next sync's to overwrite.
    if (existingTask.source === "human" && body.title !== undefined) {
      const { title, ...rest } = body;
      await renameHumanTask(ctx, taskId, title);
      const renamed =
        rest.status !== undefined ? await taskStore.update(taskId, rest) : await taskStore.getById(taskId);
      return jsonResponse(renamed);
    }
    const updated = await taskStore.update(taskId, body);

    return jsonResponse(updated);
  }

  /**
   * DELETE /tasks/:id
   */
  async function handleDeleteTask(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "hard_delete");
    if (!isValidUUID(taskId)) {
      throw new ValidationError("task_id must be a valid UUID", {
        task_id: "must be a valid UUID",
      });
    }

    const task = await taskStore.getById(taskId);
    if (!task) {
      // A tombstone is created only while the task row is locked and carries
      // the exact staged inode identity. Retrying it cannot discover or delete
      // a live task's context; it only finishes a previously authorized delete.
      if (await retryStagedTaskDeletion(deleteDeps, taskId)) {
        return new Response(null, { status: 204 });
      }
      throw new NotFoundError("Task", taskId);
    }

    await requireTeammateOrTaskEditor(pool, task, ctx, "You do not have access to this task");
    try {
      await deleteTaskResources(pool, taskId, task, deleteDeps);
    } catch (error) {
      if (!(error instanceof TaskResourceCleanupIncompleteError)) throw error;
      log.warn("Task deleted but retained resource cleanup is incomplete", {
        task_id: taskId,
        cleanup_mode: error.cleanupAuthority.cleanup_mode,
        sandbox_cleanup_pending: error.cleanupAuthority.sandbox_name !== null,
        run_cleanup_pending_count: error.cleanupAuthority.run_ids.length,
        import_cleanup_pending_count: error.cleanupAuthority.import_ids.length,
        cleanup_failure_count: error.errors.length,
      });
    }

    return new Response(null, { status: 204 });
  }

  /**
   * POST /tasks/:id/duplicate — clone a chat's result into a new "(copy)" task
   * with a fresh context window (see agent/duplicate-task.ts).
   */
  async function handleDuplicateTask(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) {
      throw new ValidationError("task_id must be a valid UUID", { task_id: "must be a valid UUID" });
    }

    const task = await taskStore.getById(taskId);
    if (!task) {
      throw new NotFoundError("Task", taskId);
    }

    // The copy is a new chat in the source's project, owned by the caller, so it
    // takes edit rights on the source chat and on that project, as POST /tasks does.
    const seed = { id: task.id, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id };
    if (!(await authorizeTaskAccess(pool, seed, ctx, "edit"))) {
      throw new ForbiddenError("You do not have edit access to this task");
    }
    if (task.project_id) {
      const access = await resolveProjectAccess(pool, task.project_id, ctx);
      if (!access || access.role === "none") throw new NotFoundError("project", "not_found");
      if (!accessRoleAllows(access.role, "edit")) throw new ForbiddenError("You can only view this project");
    }

    const newTask = await duplicateTask(
      { taskStore, sessionStore: createAgentSessionStore(pool), artifactsDir: ARTIFACTS_DIR },
      { id: task.id, title: task.title, team_id: task.team_id, project_id: task.project_id },
      ctx.userId,
    );

    log.info("Task duplicated", { source_task_id: taskId, new_task_id: newTask.id });

    return jsonResponse(newTask, 201);
  }

  return {
    handleCreateTask,
    handleListTasks,
    handleGetTask,
    handleUpdateTask,
    handleDeleteTask,
    handleDuplicateTask,
  };
}
