import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { dualWriteTaskWorkItem } from "@/tasks/work-item-dual-write.ts";
/**
 * Gallery route handlers.
 *
 * GET    /trends                    — list published+approved items (public)
 * GET    /trends/:id                — get single published item (public)
 * POST   /trends/submit             — submit a generation link (auth)
 * POST   /trends/:id/clone          — clone a gallery item's generation into user's workspace (auth)
 * GET    /admin/gallery             — list all items incl. pending (admin)
 * POST   /admin/gallery             — add item directly (admin)
 * PATCH  /admin/gallery/:id         — update item (admin)
 * DELETE /admin/gallery/:id         — delete item (admin)
 * POST   /admin/gallery/reorder     — reorder items (admin)
 * PATCH  /admin/gallery/:id/review  — approve/reject submission (admin)
 */

import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { PoolClient } from "pg";
import { IN_FLIGHT_AGENT_SESSION_STATUSES } from "@/agent/duplicate-task.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import { resolveWorkspacePathForTask } from "@/agent/workspace.ts";
import { planAdminMediaEdit } from "@/api/lib/gallery-admin-media-edit.ts";
import {
  listGalleryCategories,
  listGalleryCategoryOptions,
  readGalleryCategory,
} from "@/api/lib/gallery-categories.ts";
import { parseAgentPreviewUrl, resolvePreviewSource } from "@/api/lib/gallery-preview-source.ts";
import { publicGalleryItemVisible } from "@/api/lib/gallery-public-eligibility.ts";
import {
  GALLERY_ACTIVE_COPY_READY_SQL,
  mapManagedItemRow,
  mapPublicItemRow,
  publicGalleryItemSelect,
} from "@/api/lib/gallery-public-item-query.ts";
import {
  extractTaskIdFromUrl,
  galleryItemMayUseRun,
  resolveGalleryItemRun,
  resolveViewableRunId,
} from "@/api/lib/gallery-run-authority.ts";
import { notBlockedByViewer } from "@/api/lib/user-blocks.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTaskStore, type TaskStore } from "@/api/task-db.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { galleryFrozenContentDir, loadGalleryPublishConfig } from "@/gallery-publish/config.ts";
import { migrateGalleryItem } from "@/gallery-publish/migrate.ts";
import { createSessionGalleryPreflightSource } from "@/gallery-publish/session-source.ts";
import {
  activateGalleryPublish,
  findActiveGalleryPublish,
  findLatestReadyGalleryPublish,
} from "@/gallery-publish/store.ts";
import { freezeAndRecordGalleryPublish } from "@/gallery-publish/submit.ts";
import { accessRoleAllows, authorizeProjectForActor } from "@/projects/collaboration.ts";
import {
  ARTIFACT_PATHS,
  ConflictError,
  createLogger,
  ForbiddenError,
  isValidUUID,
  NotFoundError,
  ValidationError,
} from "@/shared/index.ts";
import { assertProjectWorkspaceRolloutAdmissionAllowed } from "@/workspace-rollout/workspace-project-rollout-state.ts";
import type { createAgentCwdHandler } from "./agent-cwd.ts";
import { galleryCacheableReadHeaders, galleryViewerId, recordGalleryItemCopy } from "./gallery-likes.ts";
import {
  buildPublicGalleryFilter,
  gallerySortOrderBy,
  parseGalleryPage,
  parseGallerySort,
  readPublicGalleryFilterInput,
} from "./gallery-list-query.ts";
import { createGallerySubmissionHandlers, parseTrendModelsField } from "./gallery-submissions.ts";
import { submitTrendsLink } from "./gallery-submit.ts";
import { maybeBackfillThumbnail, scheduleScreenshot } from "./gallery-thumbnail.ts";
import {
  createGalleryUploadHandlers,
  enqueueGalleryItemUploadsRetirement,
  type GalleryStorage,
  type OwnedMediaRow,
  parseGalleryUploadUrl,
} from "./gallery-upload.ts";
import {
  importGalleryTaskWorkspace,
  importGalleryWorkspace,
  landGalleryImportOnDrive,
} from "./gallery-workspace-import.ts";

type AgentCwd = ReturnType<typeof createAgentCwdHandler>;

/** The raw `gallery_items` columns the read-time backfills look at, before any projection. */
interface GalleryItemRow {
  id: string;
  thumbnail_url?: string | null;
  run_id?: string | null;
  submitted_url?: string | null;
  created_at: string | Date;
}

const log = createLogger("gallery");
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

async function withGalleryCloneAuthorityLease<T>(
  pool: PgPool,
  projectId: string,
  idempotencyKey: string,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [idempotencyKey]);
    // Rollout flag updates take NO KEY UPDATE. Holding the same conflicting
    // lock keeps workspace authority stable while remaining compatible with
    // the task insert's project foreign-key check.
    const project = await client.query(`SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE`, [projectId]);
    if (!project.rows[0]) throw new NotFoundError("project", projectId);
    await assertProjectWorkspaceRolloutAdmissionAllowed(client, projectId);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Read a request-body field that may arrive snake_case (the UI wire format after
 * `camelToSnake` in api/client.ts) or camelCase. The admin add/update handlers
 * historically read only camelCase keys, so the UI's `submitted_url` /
 * `access_type` / `is_published` silently dropped — items were created with no
 * URL (hence no preview and non-clickable cards). Accept both keys.
 */
export function readBodyField(obj: Record<string, unknown>, snakeKey: string, camelKey: string): unknown {
  return obj[snakeKey] ?? obj[camelKey];
}

/** True when the body carries a field under either its snake_case or camelCase key. */
export function hasBodyField(obj: Record<string, unknown>, snakeKey: string, camelKey: string): boolean {
  return snakeKey in obj || camelKey in obj;
}

export function validateCloneGalleryBody(body: unknown): { projectId: string } {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }
  const obj = body as Record<string, unknown>;
  const projectId = obj.project_id ?? obj.projectId;
  if (typeof projectId !== "string" || !isValidUUID(projectId)) {
    throw new ValidationError("project_id must be a valid UUID", {
      project_id: "must be a valid UUID",
    });
  }
  return { projectId };
}

async function authorizeGalleryCloneProject(
  pool: PgPool,
  projectId: string,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
): Promise<{ teamId: string }> {
  const projectRole = await authorizeProjectForActor(pool, projectId, ctx);
  if (!accessRoleAllows(projectRole, "edit")) {
    throw new NotFoundError("project", "not_found");
  }

  // A direct collaborator may edit a project outside their current team. The
  // clone must inherit the selected project's server-owned team, never the
  // caller's current-team context, or it becomes visible in the wrong inbox.
  const projectResult = await pool.query<{ team_id: string }>(
    `SELECT team_id FROM projects WHERE id = $1 AND status = 'active'`,
    [projectId],
  );
  const project = projectResult.rows[0];
  if (!project) {
    throw new NotFoundError("project", "not_found");
  }
  return { teamId: project.team_id };
}

/** Look up a task's brief from a studio URL. */
async function resolveTaskBrief(pool: PgPool, pageUrl: string): Promise<string | null> {
  const taskId = extractTaskIdFromUrl(pageUrl);
  if (!taskId) return null;
  const result = await pool.query<{ brief: string }>(
    `SELECT content AS brief FROM task_messages
     WHERE task_id = $1 AND role = 'user' AND message_type = 'text'
     ORDER BY created_at ASC LIMIT 1`,
    [taskId],
  );
  return result.rows[0]?.brief ?? null;
}

const IMPERSONATION_REFUSAL = "An impersonated session cannot manage the gallery";

/** Parse and validate JSON body from request. */
async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new ValidationError("Invalid JSON body");
  }
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

export interface CloneSessionDeps {
  sessionStore: Pick<AgentSessionStore, "getById" | "getOrCreate">;
  taskStore: Pick<TaskStore, "create" | "remove">;
  copyWorkspace: (srcCwd: string, destCwd: string) => Promise<void>;
  artifactsDir: string;
}

/**
 * Clone a v2 agent-session gallery item into the caller's workspace: copy the
 * source session's whole cwd into a fresh task and attach a new idle session
 * (provider_session_id = NULL → fresh context on first turn). No transcript is
 * carried over — the copied cwd files are the shared artifact and replaying a
 * stranger's chat would leak cross-user context. Mirrors duplicateTask's copy +
 * TOCTOU + rollback, minus the intent recap.
 */
export async function cloneGallerySession(
  deps: CloneSessionDeps,
  args: { sessionId: string; title: string | null; createdBy: string; teamId: string | null },
): Promise<{ id: string; title: string | null; status: string }> {
  const srcSession = await deps.sessionStore.getById(args.sessionId);
  if (!srcSession) {
    throw new ValidationError("This item cannot be cloned");
  }
  if (IN_FLIGHT_AGENT_SESSION_STATUSES.has(srcSession.status)) {
    throw new ConflictError("This design is generating right now — try again in a moment");
  }

  const baseTitle = args.title?.trim() || "Untitled";
  const newTask = await deps.taskStore.create({
    title: `${baseTitle} (copy)`,
    createdBy: args.createdBy,
    ...(args.teamId ? { teamId: args.teamId } : {}),
  });

  const newCwd = resolve(deps.artifactsDir, newTask.id);
  try {
    await deps.copyWorkspace(srcSession.cwd_path, newCwd);

    // The source belongs to another user and may start a turn mid-copy; a turn
    // that begins or completes during the async recursive copy can tear the
    // workspace. Re-read and fail closed (caller retries) rather than keep a
    // possibly-torn copy. turn_count catches a turn that started and finished
    // inside the window; status catches one still in flight when we check; the
    // id check catches a session swap.
    const postCopy = await deps.sessionStore.getById(args.sessionId);
    if (
      !postCopy ||
      postCopy.id !== srcSession.id ||
      postCopy.turn_count !== srcSession.turn_count ||
      IN_FLIGHT_AGENT_SESSION_STATUSES.has(postCopy.status)
    ) {
      throw new ConflictError("This design changed while copying — try again");
    }

    await deps.sessionStore.getOrCreate({
      taskId: newTask.id,
      provider: srcSession.provider,
      cwdPath: newCwd,
    });
  } catch (err) {
    await deps.taskStore.remove(newTask.id).catch(() => {});
    await rm(newCwd, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return { id: newTask.id, title: newTask.title, status: newTask.status };
}

export interface CloneFrozenPublishDeps {
  taskStore: Pick<TaskStore, "create" | "remove">;
  sessionStore: Pick<AgentSessionStore, "getOrCreate">;
  importTaskWorkspace: (srcCwd: string, artifactsDir: string, taskId: string) => Promise<void>;
  importProjectWorkspace?: (srcCwd: string, projectCwd: string, taskId: string) => Promise<string>;
  resolveWorkspacePath: (taskId: string) => Promise<string>;
  artifactsDir: string;
}

/**
 * Clone a Gallery item's active frozen copy into the caller's workspace — the
 * publish's own content directory is the source, never the original
 * session/run. Gallery owns its tables and never reads the source after
 * freezing (plan); Clone Design must hold that same invariant, or a clone
 * silently reintroduces the exact mutable-source dependency freezing exists
 * to remove. No transcript, no provider inherited from a source session —
 * this is a fresh chat over copied files, same shape as cloneGallerySession.
 */
export async function cloneGalleryFrozenPublish(
  deps: CloneFrozenPublishDeps,
  args: {
    frozenContentDir: string;
    title: string | null;
    createdBy: string;
    teamId: string | null;
    projectId: string;
    taskId?: string;
  },
): Promise<{ id: string; title: string | null; status: string; workspaceSourcePath: string }> {
  const baseTitle = args.title?.trim() || "Untitled";
  const newTask = await deps.taskStore.create({
    ...(args.taskId ? { id: args.taskId } : {}),
    title: `${baseTitle} (copy)`,
    createdBy: args.createdBy,
    ...(args.teamId ? { teamId: args.teamId } : {}),
    projectId: args.projectId,
  });

  const taskPrivateCwd = resolve(deps.artifactsDir, newTask.id);
  let workspaceSourcePath = ".";
  try {
    const newCwd = await deps.resolveWorkspacePath(newTask.id);
    await deps.sessionStore.getOrCreate({ taskId: newTask.id, provider: "claude", cwdPath: newCwd });
    if (newCwd === taskPrivateCwd) {
      await deps.importTaskWorkspace(args.frozenContentDir, deps.artifactsDir, newTask.id);
    } else {
      workspaceSourcePath = await (deps.importProjectWorkspace ?? importGalleryWorkspace)(
        args.frozenContentDir,
        newCwd,
        newTask.id,
      );
      await landGalleryImportOnDrive(args.projectId, newCwd, workspaceSourcePath);
    }
    // A frozen copy is immutable — no source can change mid-copy, so no
    // post-copy TOCTOU re-check is needed here (unlike cloneGallerySession).
  } catch (err) {
    await deps.taskStore.remove(newTask.id).catch(() => {});
    // Both import paths publish with an exclusive rename and clean only their
    // own staging directory on failure. Never remove the final caller-derived
    // path here: an existing collision may contain unrelated user data.
    throw err;
  }

  return { id: newTask.id, title: newTask.title, status: newTask.status, workspaceSourcePath };
}

export function createGalleryHandlers(
  pool: PgPool,
  agentCwd: AgentCwd | null = null,
  galleryPublishRoot: string = loadGalleryPublishConfig().publishRoot,
  /** Overridable so the approval gate can be tested against a temp artifacts tree. */
  artifactsDir: string = ARTIFACTS_DIR,
  galleryStorage?: GalleryStorage,
) {
  const uploadHandlers = createGalleryUploadHandlers({ pool, storage: galleryStorage, mapItemRow: mapManagedItemRow });
  const submissionHandlers = createGallerySubmissionHandlers({
    pool,
    mapItemRow: mapManagedItemRow,
    parseJsonBody,
    readBodyField,
    hasBodyField,
    onSourceChanged: (itemId, submittedUrl, runId) => scheduleScreenshot(pool, itemId, submittedUrl, runId),
  });
  /**
   * Lazily pin a listed item's missing run_id, using its creation time as the
   * cutoff for the run current at submission. Only a run the item's submitter
   * may view is attached (resolveGalleryItemRun). Runs on the raw DB row,
   * before projection: the public card never carries run_id or submitted_url.
   */
  async function backfillRunId(row: GalleryItemRow): Promise<void> {
    if (row.run_id || !row.submitted_url) return;
    const runId = await resolveGalleryItemRun(pool, {
      id: row.id,
      runId: null,
      submittedUrl: row.submitted_url,
      createdAt: new Date(row.created_at),
    });
    if (!runId) return;
    row.run_id = runId;
    pool.query(`UPDATE gallery_items SET run_id = $1 WHERE id = $2`, [runId, row.id]).catch(() => {});
  }

  /** Fire-and-forget thumbnail backfill, read off the raw DB row. */
  function backfillThumbnail(row: GalleryItemRow): void {
    maybeBackfillThumbnail(pool, {
      id: row.id,
      thumbnailUrl: row.thumbnail_url ?? null,
      runId: row.run_id ?? null,
      submittedUrl: row.submitted_url ?? null,
    });
  }

  /**
   * GET /trends — public (optional-auth), paginated
   */
  async function handleListPublished(req: Request, ctx?: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const viewerId = galleryViewerId(ctx);
    const { limit, offset } = parseGalleryPage(url.searchParams);
    const sort = parseGallerySort(url.searchParams.get("sort"));
    // One filter for the page and its total, so the count describes the same set.
    const filter = buildPublicGalleryFilter("gi", readPublicGalleryFilterInput(url.searchParams));

    // The viewer follows the filter values in both queries, so the page and its
    // total share one WHERE clause, the creator-block predicate included.
    const viewerParam = filter.values.length + 1;
    const where = `WHERE ${publicGalleryItemVisible("gi")}${filter.clause}
        AND ${notBlockedByViewer("gi.submitted_by", viewerParam)}`;
    const query = `${publicGalleryItemSelect(viewerParam)}
      ${where}
      ORDER BY ${gallerySortOrderBy(sort)}
      LIMIT $${viewerParam + 1} OFFSET $${viewerParam + 2}
    `;

    // The category set is read independently of the active filter, so every
    // consumer reuses one backend-owned taxonomy.
    const countQuery = `SELECT COUNT(*)::integer AS total
      FROM gallery_items gi
      ${where}`;
    const [result, countResult, categoryOptions] = await Promise.all([
      pool.query(query, [...filter.values, viewerId, limit, offset]),
      pool.query<{ total: number }>(countQuery, [...filter.values, viewerId]),
      listGalleryCategoryOptions(pool),
    ]);

    const rows = result.rows as GalleryItemRow[];
    await Promise.all(
      rows.map(async (row) => {
        await backfillRunId(row);
        backfillThumbnail(row);
      }),
    );

    return jsonResponse(
      {
        items: rows.map(mapPublicItemRow),
        total: countResult.rows[0]?.total ?? 0,
        categories: categoryOptions.map((option) => option.slug),
        categoryOptions,
      },
      200,
      galleryCacheableReadHeaders(viewerId),
    );
  }

  /**
   * GET /trends/:id — public
   * Lazily pins run_id from submitted_url if missing (server-side only).
   */
  async function handleGetPublished(_req: Request, itemId: string, ctx?: AuthContext): Promise<Response> {
    const viewerId = galleryViewerId(ctx);
    const result = await pool.query(
      `${publicGalleryItemSelect(2)}
       WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 2)}`,
      [itemId, viewerId],
    );

    const row = result.rows[0] as GalleryItemRow | undefined;
    if (!row) throw new NotFoundError("Gallery item", itemId);
    await backfillRunId(row);
    return jsonResponse({ item: mapPublicItemRow(row) }, 200, galleryCacheableReadHeaders(viewerId));
  }

  /**
   * POST /trends/submit — authenticated user submits a generation link
   */
  async function handleSubmitGeneration(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.userId) {
      throw new ForbiddenError("Authentication required");
    }

    const obj = await parseJsonBody(req);
    const item = await submitTrendsLink({ pool, agentCwd, galleryPublishRoot }, ctx, {
      url: typeof obj.url === "string" ? obj.url.trim() : "",
      title: typeof obj.title === "string" ? obj.title.trim() : "",
      category: obj.category,
      tags: obj.tags ?? [],
      metadata: obj.metadata,
      models: obj.models ?? [],
    });

    return jsonResponse(
      {
        item: mapManagedItemRow(item),
        message: "Submitted! Pending admin review.",
      },
      201,
    );
  }

  /**
   * GET /admin/gallery — all items including pending (admin)
   */
  async function handleListAll(req: Request, ctx: AuthContext): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    // Same match rule as the public list, so admin search never forks it.
    const filter = buildPublicGalleryFilter("gi", readPublicGalleryFilterInput(new URL(req.url).searchParams));

    const [result, categoryOptions] = await Promise.all([
      pool.query(
        `SELECT gi.id, gi.title, gi.category, gi.thumbnail_url, gi.motion_url, gi.access_type,
              gi.sort_order, gi.is_published, gi.status, gi.run_id, gi.submitted_url,
              gi.prompt, gi.tags, gi.metadata, gi.models, gi.active_publish_id, gi.unrecoverable_reason,
              gi.submitted_by, gi.reviewed_by, gi.reviewed_at, gi.added_by,
              gi.created_at, gi.updated_at,
              ${GALLERY_ACTIVE_COPY_READY_SQL} AS active_copy_ready,
              active_cover.id AS active_cover_render_id, active_cover.status AS active_cover_render_status,
              active_cover.generation AS active_cover_generation,
              latest_cover.id AS latest_cover_render_id, latest_cover.status AS latest_cover_render_status,
              latest_cover.error_code AS latest_cover_error_code,
              su.name AS submitted_by_name, su.email AS submitted_by_email,
              su.avatar_url AS author_avatar_url, su.profile_public AS author_profile_public,
              su.disabled AS author_disabled,
              ru.name AS reviewed_by_name
       FROM gallery_items gi
       LEFT JOIN users su ON gi.submitted_by = su.id
       LEFT JOIN users ru ON gi.reviewed_by = ru.id
       LEFT JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
       LEFT JOIN gallery_cover_renders active_cover
         ON active_cover.id = gi.active_cover_render_id
        AND active_cover.gallery_item_id = gi.id
        AND active_cover.status = 'ready'
        AND active_cover.source_publish_id = gi.active_publish_id
       LEFT JOIN LATERAL (
         SELECT r.id, r.status, r.error_code
           FROM gallery_cover_renders r
          WHERE r.gallery_item_id = gi.id
          ORDER BY r.seq DESC
          LIMIT 1
       ) latest_cover ON TRUE
       WHERE TRUE${filter.clause}
       ORDER BY gi.sort_order ASC, gi.created_at DESC`,
        filter.values,
      ),
      listGalleryCategoryOptions(pool),
    ]);

    const rows = result.rows as GalleryItemRow[];
    for (const row of rows) backfillThumbnail(row);
    return jsonResponse({
      items: rows.map(mapManagedItemRow),
      categories: categoryOptions.map((option) => option.slug),
      categoryOptions,
    });
  }

  /**
   * POST /admin/gallery — admin adds item directly
   */
  async function handleAddItem(req: Request, ctx: AuthContext): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);

    const obj = await parseJsonBody(req);

    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    if (!title) {
      throw new ValidationError("Title is required", { title: "required" });
    }

    const category = readGalleryCategory(obj.category, await listGalleryCategories(pool));
    const thumbnailRaw = readBodyField(obj, "thumbnail_url", "thumbnailUrl");
    const thumbnailUrl = typeof thumbnailRaw === "string" ? thumbnailRaw.trim() : null;
    const accessType = readBodyField(obj, "access_type", "accessType") === "premium" ? "premium" : "free";
    const runRaw = readBodyField(obj, "run_id", "runId");
    const explicitRunId = typeof runRaw === "string" ? runRaw.trim() : null;
    const submittedRaw = readBodyField(obj, "submitted_url", "submittedUrl");
    const submittedUrl = typeof submittedRaw === "string" ? submittedRaw.trim() : null;
    if (parseGalleryUploadUrl(submittedUrl)) {
      throw new ValidationError("Uploaded media must use the upload flow", { submitted_url: "unsupported" });
    }

    // Resolve run_id from URL if not explicitly provided
    const runId = explicitRunId ?? (submittedUrl ? await resolveViewableRunId(pool, ctx, submittedUrl) : null);

    // Resolve prompt from task brief
    const prompt = submittedUrl ? await resolveTaskBrief(pool, submittedUrl) : null;

    // Get max sort order
    const maxResult = await pool.query<{ max_order: number | null }>(
      `SELECT MAX(sort_order) AS max_order FROM gallery_items`,
    );
    const sortOrder = (maxResult.rows[0]?.max_order ?? -1) + 1;

    const result = await pool.query(
      `INSERT INTO gallery_items (title, category, thumbnail_url, access_type, sort_order,
                                   is_published, status, run_id, submitted_url, added_by, prompt)
       VALUES ($1, $2, $3, $4, $5, TRUE, 'approved', $6, $7, $8, $9)
       RETURNING *`,
      [title, category, thumbnailUrl, accessType, sortOrder, runId, submittedUrl, ctx.userId, prompt],
    );

    let item = result.rows[0] as any;

    // Admin direct-add uses the same freeze path as submission (plan: "Admin
    // direct-add uses the same path"), but activates immediately since the
    // item is already approved — no separate review step to wait for.
    const addedShare = submittedUrl ? parseAgentPreviewUrl(submittedUrl) : null;
    if (addedShare && agentCwd) {
      await freezeAndRecordGalleryPublish({
        pool,
        source: createSessionGalleryPreflightSource(agentCwd, addedShare.sessionId),
        publishRoot: galleryPublishRoot,
        galleryItemId: item.id,
        entryPath: addedShare.file,
        provenance: "admin-direct-add",
        sourceUrl: submittedUrl,
        createdBy: ctx.userId,
        actor: { kind: "runner", principal: ctx.userId },
        activateOnReady: true,
      }).catch((err: unknown) => {
        log.error("gallery freeze crashed after admin direct-add", { err, itemId: item.id });
        return null;
      });
      // The freeze above activates on success, so the INSERT's row is already
      // stale — same reason handleReviewItem re-reads.
      item = (await readItemWithActivePublish(item.id)) ?? item;
    }

    // Auto-screenshot the URL for thumbnail — use pinned run_id
    if (submittedUrl) {
      scheduleScreenshot(pool, item.id, submittedUrl, runId);
    }

    return jsonResponse({ item: mapManagedItemRow(item) }, 201);
  }

  /**
   * PATCH /admin/gallery/:id — update item (admin)
   */
  async function handleUpdateItem(req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);

    const obj = await parseJsonBody(req);

    const setClauses: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;
    let nextSubmittedUrl: string | null | undefined;

    if ("title" in obj) {
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      if (!title) throw new ValidationError("Title cannot be empty");
      setClauses.push(`title = $${paramIndex++}`);
      values.push(title);
    }
    if ("category" in obj) {
      const category = readGalleryCategory(obj.category, await listGalleryCategories(pool));
      setClauses.push(`category = $${paramIndex++}`);
      values.push(category);
    }
    let nextThumbnailUrl: string | null | undefined;
    if (hasBodyField(obj, "thumbnail_url", "thumbnailUrl")) {
      const v = readBodyField(obj, "thumbnail_url", "thumbnailUrl");
      nextThumbnailUrl = typeof v === "string" ? v.trim() : null;
    }
    if (hasBodyField(obj, "access_type", "accessType")) {
      const at = readBodyField(obj, "access_type", "accessType") === "premium" ? "premium" : "free";
      setClauses.push(`access_type = $${paramIndex++}`);
      values.push(at);
    }
    if ("models" in obj) {
      setClauses.push(`models = $${paramIndex++}::jsonb`);
      values.push(JSON.stringify(parseTrendModelsField(obj.models)));
    }
    if (hasBodyField(obj, "is_published", "isPublished")) {
      setClauses.push(`is_published = $${paramIndex++}`);
      values.push(!!readBodyField(obj, "is_published", "isPublished"));
    }
    if (hasBodyField(obj, "submitted_url", "submittedUrl")) {
      const v = readBodyField(obj, "submitted_url", "submittedUrl");
      nextSubmittedUrl = typeof v === "string" ? v.trim() : null;
      if (parseGalleryUploadUrl(nextSubmittedUrl)) {
        throw new ValidationError("Uploaded media must use the upload flow", { submitted_url: "unsupported" });
      }
      setClauses.push(`submitted_url = $${paramIndex++}`);
      values.push(nextSubmittedUrl);
    }

    if (setClauses.length === 0 && nextThumbnailUrl === undefined) {
      throw new ValidationError("No valid fields to update");
    }

    let result: { rows: Record<string, unknown>[] };
    let posterCleared = false;
    if (nextSubmittedUrl !== undefined || nextThumbnailUrl !== undefined) {
      // Media edits read the locked row so a replaced source or still retires the
      // file it pointed at in the same transaction as the URL write.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query<OwnedMediaRow & { id: string }>(
          `SELECT id, submitted_url, thumbnail_url, motion_url, thumbnail_auto_poster
             FROM gallery_items WHERE id = $1 FOR UPDATE`,
          [itemId],
        );
        const current = locked.rows[0];
        if (!current) throw new NotFoundError("Gallery item", itemId);
        const still = await planAdminMediaEdit(client, {
          current,
          nextSubmittedUrl,
          nextThumbnailUrl,
          storage: galleryStorage,
        });
        posterCleared = still.kind === "clear";
        if (posterCleared) {
          setClauses.push("thumbnail_url = NULL", "thumbnail_auto_poster = FALSE");
        } else if (still.kind === "set") {
          // A still an admin sets is never a generated poster.
          setClauses.push(`thumbnail_url = $${paramIndex++}`, "thumbnail_auto_poster = FALSE");
          values.push(still.url);
        } else if (setClauses.length === 0) {
          // Resending the current still is a no-op that still returns the row.
          setClauses.push("thumbnail_url = thumbnail_url");
        }
        values.push(itemId);
        result = await client.query(
          `UPDATE gallery_items SET ${setClauses.join(", ")}
             WHERE id = $${paramIndex}
             RETURNING *`,
          values,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } else {
      values.push(itemId);
      result = await pool.query(
        `UPDATE gallery_items SET ${setClauses.join(", ")}
           WHERE id = $${paramIndex}
           RETURNING *`,
        values,
      );
    }

    const item = result.rows[0] as any;
    if (!item) {
      throw new NotFoundError("Gallery item", itemId);
    }
    // The new source gets a fresh still, as an owner source change does.
    if (posterCleared && nextSubmittedUrl) {
      scheduleScreenshot(pool, item.id, nextSubmittedUrl, item.run_id ?? null);
    }

    return jsonResponse({ item: mapManagedItemRow(item) });
  }

  /**
   * DELETE /admin/gallery/:id — delete item (admin)
   */
  async function handleDeleteItem(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query<{
        submitted_url: string | null;
        thumbnail_url: string | null;
        motion_url: string | null;
      }>(`SELECT submitted_url, thumbnail_url, motion_url FROM gallery_items WHERE id = $1 FOR UPDATE`, [itemId]);
      const item = current.rows[0];
      if (!item) throw new NotFoundError("Gallery item", itemId);
      await enqueueGalleryItemUploadsRetirement(client, itemId, [
        item.submitted_url,
        item.thumbnail_url,
        item.motion_url,
      ]);
      await client.query(`DELETE FROM gallery_items WHERE id = $1`, [itemId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    return jsonResponse({ message: "Gallery item deleted" });
  }

  /**
   * POST /admin/gallery/reorder — reorder items (admin)
   */
  async function handleReorder(req: Request, ctx: AuthContext): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);

    const obj = await parseJsonBody(req);

    const items = Array.isArray(obj.items) ? obj.items : [];
    if (items.length === 0) {
      throw new ValidationError("Items array is required");
    }

    // Update sort_order for each item in a transaction
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as Record<string, unknown>;
        if (typeof item.id === "string") {
          await client.query(`UPDATE gallery_items SET sort_order = $1 WHERE id = $2`, [i, item.id]);
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    return jsonResponse({ message: "Reorder complete" });
  }

  /**
   * Re-read an item WITH its active publish joined in.
   *
   * Any handler that activates a copy and then responds must call this: the row
   * it already has predates the activation, and a bare `RETURNING *` carries no
   * join fields either way, so responding with it reports `activePublishId` and
   * the cover as null on an item that just went live.
   */
  async function readItemWithActivePublish(itemId: string): Promise<Record<string, unknown> | null> {
    const { rows } = await pool.query(
      `SELECT gi.*,
              ${GALLERY_ACTIVE_COPY_READY_SQL} AS active_copy_ready,
              active_cover.id AS active_cover_render_id, active_cover.status AS active_cover_render_status,
              active_cover.generation AS active_cover_generation
         FROM gallery_items gi
         LEFT JOIN gallery_publishes gp ON gp.id = gi.active_publish_id
         LEFT JOIN gallery_cover_renders active_cover
           ON active_cover.id = gi.active_cover_render_id
          AND active_cover.gallery_item_id = gi.id
          AND active_cover.status = 'ready'
          AND active_cover.source_publish_id = gi.active_publish_id
        WHERE gi.id = $1`,
      [itemId],
    );
    return (rows[0] as Record<string, unknown> | undefined) ?? null;
  }

  /**
   * Items that were already `pending` when copy-on-submit shipped never froze at
   * submission, so approval takes one opportunistic shot at freezing from the
   * recorded source. Success means they go live on a frozen copy immediately,
   * with no second trip to the migration screen.
   *
   * Failure is deliberately NOT an error. There is one format: an item with no
   * frozen copy renders as a static thumbnail card, and that is a defined
   * terminal state, not a broken one. Refusing the approval instead would invent
   * a second behaviour that exists nowhere else in the feature, block an admin
   * on a live path, and duplicate a job the migration screen already owns — it
   * lists exactly this population, with the same verdict and the same per-item
   * freeze. The safety property the plan actually asks for ("never approved onto
   * a mutable URL") holds either way, because the public renderer no longer has
   * a mutable-source path at all.
   *
   * A failed attempt still records its reason, so the item shows up on the
   * migration screen as blocked or unrecoverable rather than silently.
   */
  async function tryFreezeBeforeApproval(
    ctx: AuthContext,
    itemId: string,
    provenance: { runId: string | null; submittedUrl: string | null },
  ): Promise<void> {
    if (await findLatestReadyGalleryPublish(pool, itemId)) return;

    const source = resolvePreviewSource(provenance);
    if (!source) return;
    if (source.kind === "session" && !agentCwd) return;
    // A frozen copy is public once approved: never freeze a run the item's
    // submitter cannot view.
    if (source.kind === "run" && !(await galleryItemMayUseRun(pool, itemId, source.runId))) return;

    const outcome = await migrateGalleryItem(
      pool,
      galleryPublishRoot,
      itemId,
      source.kind === "session"
        ? { kind: "session", sessionId: source.sessionId, file: source.file, agentCwd: agentCwd as AgentCwd }
        : { kind: "run", runId: source.runId, artifactsDir },
      { kind: "runner", principal: ctx.userId },
    );
    if (outcome.outcome !== "ready") {
      log.info("approval could not freeze a legacy pending item; it publishes as a thumbnail card", {
        itemId,
        reason: outcome.outcome === "unrecoverable" ? outcome.reason : outcome.failureCode,
      });
    }
  }

  /**
   * PATCH /admin/gallery/:id/review — approve or reject submission (admin)
   */
  async function handleReviewItem(req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);

    const obj = await parseJsonBody(req);

    const status = typeof obj.status === "string" ? obj.status : "";
    if (status !== "approved" && status !== "rejected") {
      throw new ValidationError("Status must be 'approved' or 'rejected'");
    }

    const isPublished = status === "approved";

    // Resolve prompt from task brief on approval
    let prompt: string | null = null;
    if (isPublished) {
      // Get the submitted URL and run_id to resolve the task brief
      const existing = await pool.query<{ submitted_url: string | null; run_id: string | null }>(
        `SELECT submitted_url, run_id FROM gallery_items WHERE id = $1`,
        [itemId],
      );
      const submittedUrl = existing.rows[0]?.submitted_url;
      if (submittedUrl) {
        prompt = await resolveTaskBrief(pool, submittedUrl);
      }

      // Items already `pending` when copy-on-submit shipped have no frozen copy,
      // because nothing froze at their submission. Take one shot at freezing
      // from the recorded source so a clean one goes live on a copy right away.
      await tryFreezeBeforeApproval(ctx, itemId, {
        runId: existing.rows[0]?.run_id ?? null,
        submittedUrl: submittedUrl ?? null,
      });
    }

    // Get max sort order if approving
    let sortOrder = 0;
    if (isPublished) {
      const maxResult = await pool.query<{ max_order: number | null }>(
        `SELECT MAX(sort_order) AS max_order FROM gallery_items`,
      );
      sortOrder = (maxResult.rows[0]?.max_order ?? -1) + 1;
    }

    const result = await pool.query(
      `UPDATE gallery_items
       SET status = $1, is_published = $2, reviewed_by = $3, reviewed_at = NOW(),
           sort_order = CASE WHEN $2 = TRUE THEN $4 ELSE sort_order END,
           prompt = COALESCE($6, prompt)
       WHERE id = $5
       RETURNING *`,
      [status, isPublished, ctx.userId, sortOrder, itemId, prompt],
    );

    let item = result.rows[0] as any;
    if (!item) {
      throw new NotFoundError("Gallery item", itemId);
    }

    // Approval only flips the active pointer, and only for a copy that
    // finished — it never re-reads submitted_url. An item with no ready
    // publish yet (not a share-link submission, or freeze hasn't landed)
    // approves as before with no pointer; PR2 renders that as a thumbnail
    // card. This is NOT the migration's hard "refuse without a copy" gate —
    // that gate is scoped to Feature 3's retrofit of pre-existing items.
    if (isPublished) {
      const ready = await findLatestReadyGalleryPublish(pool, itemId);
      if (ready) {
        await activateGalleryPublish(pool, { galleryItemId: itemId, publishId: ready.id });
      }
      item = (await readItemWithActivePublish(itemId)) ?? item;
    }

    // Auto-screenshot on approval — use pinned run_id if available
    if (status === "approved" && item.submitted_url && !parseGalleryUploadUrl(item.submitted_url)) {
      scheduleScreenshot(pool, item.id, item.submitted_url, item.run_id);
    }

    return jsonResponse({ item: mapManagedItemRow(item) });
  }

  /**
   * POST /trends/:id/clone — clone a gallery item's generation into the user's workspace
   */
  async function handleCloneItem(req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) {
      throw new ForbiddenError("Authentication required");
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }
    const { projectId } = validateCloneGalleryBody(rawBody);
    const cloneRequestId = req.headers.get("Idempotency-Key")?.trim() ?? "";
    if (!isValidUUID(cloneRequestId)) {
      throw new ValidationError("Idempotency-Key must be a UUID", { "Idempotency-Key": "invalid" });
    }
    const { teamId: projectTeamId } = await authorizeGalleryCloneProject(pool, projectId, ctx);

    return withGalleryCloneAuthorityLease(pool, projectId, cloneRequestId, async (authorityClient) => {
      // 1. Fetch the gallery item. Copy admits exactly the Trends the public
      // list and detail show (the shared visibility predicate); premium is
      // visible but not copyable.
      const itemResult = await authorityClient.query(
        `SELECT gi.id, gi.title, gi.run_id, gi.submitted_url, gi.access_type,
                gi.created_at, gi.submitted_by
           FROM gallery_items gi
          WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")}`,
        [itemId],
      );
      const item = itemResult.rows[0] as any;
      if (!item) {
        throw new NotFoundError("Gallery item", itemId);
      }
      if (item.access_type === "premium") {
        throw new ForbiddenError("Premium items cannot be cloned");
      }

      const activePublish = await findActiveGalleryPublish(authorityClient as never, itemId);

      const replay = await authorityClient.query<{
        id: string;
        title: string | null;
        status: string;
        created_by: string | null;
        project_id: string | null;
        cwd_path: string | null;
        provider_options: unknown;
      }>(
        `SELECT t.id, t.title, t.status, t.created_by, t.project_id, s.cwd_path, s.provider_options
         FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
         LEFT JOIN LATERAL (
           SELECT cwd_path, provider_options FROM agent_sessions
            WHERE task_id = t.id AND status <> 'archived'
            ORDER BY created_at DESC LIMIT 1
         ) s ON TRUE
        WHERE t.id = $1`,
        [cloneRequestId],
      );
      const replayTask = replay.rows[0];
      if (replayTask) {
        const providerOptions =
          replayTask.provider_options && typeof replayTask.provider_options === "object"
            ? (replayTask.provider_options as Record<string, unknown>)
            : {};
        const receipt = providerOptions.gallery_clone_receipt;
        const validReceipt =
          receipt !== null &&
          typeof receipt === "object" &&
          (receipt as Record<string, unknown>).state === "completed" &&
          (receipt as Record<string, unknown>).item_id === itemId &&
          (receipt as Record<string, unknown>).project_id === projectId &&
          typeof (receipt as Record<string, unknown>).source_path === "string";
        if (
          replayTask.created_by !== ctx.userId ||
          replayTask.project_id !== projectId ||
          !replayTask.cwd_path ||
          !validReceipt
        ) {
          throw new ConflictError("Idempotency-Key was already used for a different Trend copy");
        }
        return jsonResponse(
          {
            task: {
              id: replayTask.id,
              title: replayTask.title,
              status: replayTask.status,
              workspace_source_path: (receipt as Record<string, unknown>).source_path,
            },
          },
          201,
        );
      }

      // Counted here, past the replay return, so a retried request never counts
      // twice; a failed copy below rolls the record back with the lease.
      await recordGalleryItemCopy(authorityClient, { itemId, userId: ctx.userId, submittedBy: item.submitted_by });
      const source = resolvePreviewSource({ runId: item.run_id, submittedUrl: item.submitted_url });

      // Clone the frozen copy when this item has one — never the live source,
      // for exactly the reason Gallery freezes at all (plan: "Gallery ... never
      // reads the source after freezing"). Scoped to share-link items: a
      // legacy run-based item's completed run artifact is already immutable,
      // so it keeps its existing (unaffected) run-based clone below until
      // Feature 3 migrates it too.
      if (activePublish) {
        const cloned = await cloneGalleryFrozenPublish(
          {
            taskStore: createTaskStore(authorityClient as never),
            sessionStore: {
              getOrCreate: async ({ taskId, provider, cwdPath }) => {
                const inserted = await authorityClient.query(
                  `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
                   VALUES ($1, $2, $3, $4, 'idle')
                   RETURNING *`,
                  [crypto.randomUUID(), taskId, provider, cwdPath],
                );
                return inserted.rows[0] as never;
              },
            },
            importTaskWorkspace: importGalleryTaskWorkspace,
            importProjectWorkspace: (sourceCwd, projectCwd, taskId) =>
              importGalleryWorkspace(sourceCwd, projectCwd, taskId, artifactsDir),
            resolveWorkspacePath: (taskId) => resolveWorkspacePathForTask(authorityClient, taskId, artifactsDir),
            artifactsDir,
          },
          {
            frozenContentDir: galleryFrozenContentDir(galleryPublishRoot, itemId, activePublish.bundleDigest),
            title: item.title ?? null,
            createdBy: ctx.userId,
            teamId: projectTeamId,
            projectId,
            taskId: cloneRequestId,
          },
        );
        const neutralBrief = `Remixed from "${item.title ?? "Untitled"}"`;
        const clonedSession = await authorityClient.query<{ id: string }>(
          `SELECT id FROM agent_sessions WHERE task_id = $1 AND status <> 'archived' ORDER BY created_at DESC LIMIT 1`,
          [cloned.id],
        );
        await authorityClient.query(
          `INSERT INTO task_messages (task_id, role, content, message_type) VALUES ($1, 'user', $2, 'text')`,
          [cloned.id, neutralBrief],
        );
        if (clonedSession.rows[0]) {
          await authorityClient.query(
            `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
             VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, NOW())`,
            [
              crypto.randomUUID(),
              clonedSession.rows[0].id,
              serializeJsonbContent({ type: "message", role: "user", text: neutralBrief }),
            ],
          );
        }
        await authorityClient.query(
          `UPDATE agent_sessions
              SET provider_options = jsonb_set(
                    COALESCE(provider_options, '{}'::jsonb),
                    '{gallery_clone_receipt}',
                    $2::jsonb,
                    true
                  )
            WHERE task_id = $1 AND status <> 'archived'`,
          [
            cloned.id,
            JSON.stringify({
              state: "completed",
              item_id: itemId,
              project_id: projectId,
              source_path: cloned.workspaceSourcePath,
            }),
          ],
        );
        log.info("Cloned gallery item (frozen publish)", {
          itemId,
          publishId: activePublish.id,
          newTaskId: cloned.id,
          userId: ctx.userId,
        });
        return jsonResponse(
          {
            task: {
              id: cloned.id,
              title: cloned.title,
              status: cloned.status,
              workspace_source_path: cloned.workspaceSourcePath,
            },
          },
          201,
        );
      }

      // A share-link item with no frozen copy yet has nothing safe to clone
      // from — cloning its live session would reintroduce exactly the
      // mutable-source dependency freezing removes. Disable with an honest
      // reason (plan) rather than fall back to a different, unfrozen result.
      if (source?.kind === "session") {
        throw new ValidationError("This showcase hasn't finished processing yet — check back in a moment", {
          itemId: "not_yet_frozen",
        });
      }

      // Legacy run-based items (no session source) fall through to the
      // unaffected run-based path below.

      // 2. Resolve run_id
      // Only a run the item's submitter may view is copied (resolveGalleryItemRun).
      const runId = await resolveGalleryItemRun(authorityClient as never, {
        id: item.id,
        runId: item.run_id,
        submittedUrl: item.submitted_url,
        createdAt: new Date(item.created_at),
      });
      if (!runId) {
        throw new ValidationError("This item has no associated generation to clone");
      }

      // 3. Find the original step with artifacts
      const stepResult = await authorityClient.query(
        `SELECT s.phase, s.role AS step_role
       FROM steps s
       WHERE s.run_id = $1
         AND s.role = 'ui_designer'
         AND s.status = 'completed'
         AND s.output ? 'artifact_path'
       ORDER BY s.ended_at DESC
       LIMIT 1`,
        [runId],
      );
      const originalStep = stepResult.rows[0] as any;
      if (!originalStep) {
        throw new ValidationError("No completed artifact found for this generation");
      }

      // 4. Verify artifact files exist on disk and path stays within ARTIFACTS_DIR
      const srcDir = resolve(artifactsDir, runId, originalStep.phase);
      if (!srcDir.startsWith(artifactsDir)) {
        throw new ValidationError("Invalid artifact path");
      }
      if (!existsSync(resolve(srcDir, ARTIFACT_PATHS.INDEX_HTML))) {
        throw new ValidationError("Artifact files not found on disk");
      }

      // 5. Seed a neutral remix brief. The maker's original prompt is private.
      const brief = `Remixed from "${item.title ?? "Untitled"}"`;
      const title = item.title ?? null;

      // 6. Create task + run + step in a transaction
      const newRunId = crypto.randomUUID();
      const idempotencyKey = crypto.randomUUID();
      const dstDir = resolve(artifactsDir, newRunId, originalStep.phase);
      const artifactPath = resolve(dstDir, ARTIFACT_PATHS.INDEX_HTML);
      const stepOutput = JSON.stringify({
        artifact_path: artifactPath,
        artifacts: [
          {
            type: "html",
            url: `/artifacts/${newRunId}/${originalStep.phase}/${ARTIFACT_PATHS.INDEX_HTML}`,
          },
        ],
      });

      const client = authorityClient;
      let newTaskId: string;
      let workspaceCwd: string;
      const taskResult = await client.query(
        `INSERT INTO tasks (id, title, status, created_by, team_id, project_id)
         VALUES ($1, $2, 'completed', $3, $4, $5)
         RETURNING id`,
        [cloneRequestId, title, ctx.userId, projectTeamId, projectId],
      );
      newTaskId = (taskResult.rows[0] as any).id;
      await dualWriteTaskWorkItem(client, newTaskId, { description: brief, createdVia: "message" });
      workspaceCwd = await resolveWorkspacePathForTask(client, newTaskId, artifactsDir);

      if (brief.trim().length > 0) {
        await client.query(
          `INSERT INTO task_messages (task_id, role, content, message_type) VALUES ($1, 'user', $2, 'text')`,
          [newTaskId, brief],
        );
      }

      await client.query(
        `INSERT INTO runs (id, task_id, status, role, idempotency_key, started_at, ended_at)
         VALUES ($1, $2, 'completed', $3, $4, NOW(), NOW())`,
        [newRunId, newTaskId, originalStep.step_role, idempotencyKey],
      );

      await client.query(
        `INSERT INTO steps (run_id, phase, role, status, output, started_at, ended_at)
         VALUES ($1, $2, $3, 'completed', $4, NOW(), NOW())`,
        [newRunId, originalStep.phase, originalStep.step_role, stepOutput],
      );

      // Pre-create v2 agent_session + a seed message so the cloned task page
      // renders the artifact preview immediately. cwd_path points at the
      // task's server-resolved workspace; the empty `agent_messages` count is what flips
      // the chat view between "Start the conversation" and the populated
      // task workspace, so we drop one message envelope.
      const newSessionId = crypto.randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $2, 'claude', $3, 'idle')`,
        [newSessionId, newTaskId, workspaceCwd],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, NOW())`,
        [crypto.randomUUID(), newSessionId, serializeJsonbContent({ type: "message", role: "user", text: brief })],
      );

      // 7. Copy the artifact while the authority transaction is still open;
      // the receipt and all DB rows commit only after publication succeeds.
      let workspaceSourcePath = ".";
      try {
        await cp(srcDir, dstDir, { recursive: true });
        const taskPrivateCwd = resolve(artifactsDir, newTaskId);
        if (workspaceCwd === taskPrivateCwd) {
          await importGalleryTaskWorkspace(srcDir, artifactsDir, newTaskId);
        } else {
          workspaceSourcePath = await importGalleryWorkspace(srcDir, workspaceCwd, newTaskId);
          await landGalleryImportOnDrive(projectId, workspaceCwd, workspaceSourcePath);
        }
      } catch (copyErr) {
        log.error("Artifact copy failed; rolling back clone transaction", {
          newTaskId,
          newRunId,
          error: String(copyErr),
        });
        await rm(dstDir, { recursive: true, force: true }).catch(() => {});
        throw new ValidationError("Failed to clone artifact files");
      }
      await authorityClient.query(
        `UPDATE agent_sessions
            SET provider_options = jsonb_set(
                  COALESCE(provider_options, '{}'::jsonb),
                  '{gallery_clone_receipt}',
                  $2::jsonb,
                  true
                )
          WHERE task_id = $1 AND status <> 'archived'`,
        [
          newTaskId,
          JSON.stringify({
            state: "completed",
            item_id: itemId,
            project_id: projectId,
            source_path: workspaceSourcePath,
          }),
        ],
      );
      log.info("Cloned gallery item", { itemId, srcRunId: runId, newRunId, newTaskId, userId: ctx.userId });

      // 8. Return the new task
      return jsonResponse(
        {
          task: {
            id: newTaskId,
            title,
            brief,
            status: "completed",
            artifact_run_id: newRunId,
            artifact_phase: originalStep.phase,
            workspace_source_path: workspaceSourcePath,
          },
        },
        201,
      );
    });
  }

  return {
    handleListPublished,
    handleGetPublished,
    handleSubmitGeneration,
    ...uploadHandlers,
    ...submissionHandlers,
    handleCloneItem,
    handleListAll,
    handleAddItem,
    handleUpdateItem,
    handleDeleteItem,
    handleReorder,
    handleReviewItem,
  };
}
