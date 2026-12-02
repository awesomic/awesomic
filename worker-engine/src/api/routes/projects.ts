import { legacyTaskKindSql } from "@/projects/chat-access.ts";
/**
 * Projects CRUD routes — FINAL-PLAN §3.3.1.
 *
 * All routes:
 *   - snake_case over the wire (AGENTS.md § Non-negotiable implementation rules).
 *   - Team-scoped via `withProjectAccess` for per-project operations;
 *     `GET /api/projects` and `POST /api/projects` need `withAuth` plus
 *     a team-scoped auth context.
 *
 * Wired into the server router in T1.A.7 (agent-start extension lands
 * alongside — same day).
 */

import {
  type EvictChatSessions,
  evictRemovedMemberChats,
  hasMemberChats,
  type StopProjectPreview,
} from "@/api/lib/evict-removed-member-chats.ts";
import { PROJECT_FREE_SUBDOMAINS } from "@/api/lib/site-project-subdomain.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
  requireProjectsFlag,
} from "@/api/middleware/project-access.ts";
import { type TaskStore, withoutPreviewBookkeeping } from "@/api/task-db.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { BrowserCleanupService } from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  archiveProject,
  createProjectLifecycle,
  createProject as createProjectRow,
  inProjectTransaction,
  normalizeProjectName,
  type ProjectRowPatch,
  writeProjectUpdate,
} from "@/modules/projects/index.ts";
import {
  accessRoleAllows,
  deriveProjectAccessRole,
  effectiveCollaboratorSql,
  loadProjectActivity,
  loadProjectCollaboratorSummaries,
  type ProjectAccessRole,
  type ProjectCollaboratorRole,
  type ProjectDefaultAccess,
  recordProjectActivity,
  teamMembershipSql,
} from "@/projects/collaboration.ts";
import { addProjectCollaborator } from "@/projects/share-project.ts";
import { loadViewerScope } from "@/projects/viewer-scope.ts";
import { parseWorkspaceModelEnabled } from "@/projects/workspace-model-flag.ts";
import type { CloudRunnerProjectRunnersRetirer } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import { prepareProjectRuntimeBounded } from "@/sandbox/cloud-runner/spare-pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { loadPinnedTaskIds } from "@/tasks/chat-pins.ts";
import {
  applyWorkspaceProjectRollout,
  dryRunWorkspaceProjectRollout,
  rollbackWorkspaceProjectRollout,
} from "@/workspace-rollout/workspace-project-rollout-apply.ts";
import {
  beginProjectWorkspaceQuiesce,
  completeProjectWorkspaceQuiesce,
  loadProjectWorkspaceRolloutState,
  type ProjectWorkspaceRolloutClient,
  type ProjectWorkspaceRolloutRow,
  withProjectWorkspaceModelFlagTransition,
} from "@/workspace-rollout/workspace-project-rollout-state.ts";

// ────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────

const VALID_VISIBILITIES = new Set(["private", "team"]);
const VALID_STATUSES = new Set(["active", "archived"]);
const VALID_DEFAULT_ACCESS = new Set(["view", "edit"]);
const PROJECT_RUNTIME_PREPARATION_TIMEOUT_MS = 5_000;
const log = createLogger("projects-routes");

type ProjectVisibility = "private" | "team";
type ProjectStatus = "active" | "archived";

interface CreateProjectBody {
  name: string;
  description?: string | null;
  visibility?: ProjectVisibility;
  default_access?: ProjectDefaultAccess;
}

interface UpdateProjectBody {
  name?: string;
  description?: string | null;
  visibility?: ProjectVisibility;
  default_access?: ProjectDefaultAccess;
  status?: ProjectStatus;
  cover_image_path?: string | null;
  workspace_model_enabled?: boolean;
}

interface WorkspaceRolloutActionBody {
  action?: unknown;
  cohort_key?: unknown;
  operation_id?: unknown;
}

interface ProjectResponseRow {
  id: string;
  team_id: string;
  name: string;
  slug: string;
  description: string | null;
  visibility: ProjectVisibility;
  default_access: ProjectDefaultAccess;
  kind: "standard" | "inbox";
  status: ProjectStatus;
  cover_image_path: string | null;
  workspace_model_enabled: unknown;
  marketplace_project_id: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  collaborator_role: ProjectCollaboratorRole | null;
  is_favorite: boolean;
  /** The last Files mirror refresh of the project Drive hit a scan cap (single-project reads only). */
  files_mirror_incomplete?: boolean;
}

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────

/**
 * Parse the `?limit=` query param for `GET /projects/:id/tasks`. Returns
 * the default 50 when absent; throws `ValidationError` on non-integer /
 * out-of-range values. Extracted for unit-testability — the route handler
 * is wrapped in middleware which makes direct invocation awkward.
 */
const PROJECT_TASKS_MAX_LIMIT = 200;

export function parseProjectTasksLimit(raw: string | null): number {
  if (raw === null) return 50;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > PROJECT_TASKS_MAX_LIMIT || String(parsed) !== raw) {
    throw new ValidationError(`limit must be an integer between 1 and ${PROJECT_TASKS_MAX_LIMIT}`);
  }
  return parsed;
}

function validateUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[a-f0-9-]{36}$/.test(raw)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return raw;
}

function validateDescription(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") throw new ValidationError("description must be a string or null");
  const trimmed = raw.trim();
  return trimmed || null;
}

function validateVisibility(raw: unknown): ProjectVisibility {
  if (typeof raw !== "string" || !VALID_VISIBILITIES.has(raw)) {
    throw new ValidationError(`visibility must be one of: ${[...VALID_VISIBILITIES].join(", ")}`);
  }
  return raw as ProjectVisibility;
}

function validateStatus(raw: unknown): ProjectStatus {
  if (typeof raw !== "string" || !VALID_STATUSES.has(raw)) {
    throw new ValidationError(`status must be one of: ${[...VALID_STATUSES].join(", ")}`);
  }
  return raw as ProjectStatus;
}

function validateDefaultAccess(raw: unknown): ProjectDefaultAccess {
  if (typeof raw !== "string" || !VALID_DEFAULT_ACCESS.has(raw)) {
    throw new ValidationError(`default_access must be one of: ${[...VALID_DEFAULT_ACCESS].join(", ")}`);
  }
  return raw as ProjectDefaultAccess;
}

function requireProjectOwner(ctx: ProjectAccessContext): void {
  if (ctx.projectRole !== "owner") {
    throw new ValidationError("only project owners can manage sharing");
  }
}

function requireWorkspaceModelFlagAdmin(ctx: ProjectAccessContext): void {
  if (ctx.userRole !== "admin") {
    throw new ForbiddenError("Platform admin access required to change workspace_model_enabled");
  }
}

function requireWorkspaceRolloutAdmin(ctx: ProjectAccessContext): void {
  if (ctx.userRole !== "admin") {
    throw new ForbiddenError("Platform admin access required to manage project workspace rollout");
  }
}

function validateWorkspaceRolloutOperationId(raw: unknown, required: boolean): string | undefined {
  if (raw === undefined && !required) return undefined;
  if (
    typeof raw !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(raw)
  ) {
    throw new ValidationError(`operation_id must be ${required ? "a" : "an optional"} UUID`);
  }
  return raw;
}

function validateWorkspaceRolloutCohortKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw)) {
    throw new ValidationError("cohort_key must be 1-48 lowercase letters, digits, underscores, or hyphens");
  }
  return raw;
}

function projectCanEdit(role: ProjectAccessRole): boolean {
  return accessRoleAllows(role, "edit");
}

function serializeWorkspaceRolloutStatus(row: ProjectWorkspaceRolloutRow | null) {
  if (!row) return null;
  return {
    operation_id: row.operation_id,
    cohort_key: row.cohort_key,
    state: row.state,
    created_at: row.created_at,
    updated_at: row.updated_at,
    quiesce_started_at: row.quiesce_started_at,
    quiesced_at: row.quiesced_at,
    apply_started_at: row.apply_started_at,
    applied_at: row.applied_at,
    enabled_at: row.enabled_at,
    rolled_back_at: row.rolled_back_at,
    failed_at: row.failed_at,
    error_code: row.error_code,
    report_fingerprint: row.report_fingerprint,
    plan_fingerprint: row.plan_fingerprint ?? null,
    manifest_fingerprint: row.manifest_fingerprint ?? null,
    applied_file_count: row.applied_file_count ?? 0,
    retained_copy_status: row.retained_copy_status ?? "none",
    files_mutation_status: row.state === "enabled" ? "blocked_pending_descriptor_convergence" : "rollout_state_fenced",
  };
}

// ────────────────────────────────────────────────────────────────────
// Route handlers
// ────────────────────────────────────────────────────────────────────

export function createProjectsRoutes(
  pool: PgPool,
  taskStore?: TaskStore,
  deps: {
    evictChatSessions?: EvictChatSessions;
    stopProjectPreview?: StopProjectPreview;
    /** Stops a removed member's in-app browser in the project; absent where no browser runs. */
    browser?: BrowserCleanupService;
    retireProjectVm?: (projectId: string) => Promise<unknown>;
    retireCloudRunnerProjectRunners?: CloudRunnerProjectRunnersRetirer;
    prepareProjectRuntime?: (
      projectId: string,
    ) => Promise<{ outcome: "prepared"; source: "spare" | "create" } | { outcome: "failed"; reason: string }>;
    /** Test seam only; Production keeps the approved five-second response bound. */
    projectRuntimePreparationTimeoutMs?: number;
    /** The dedicated turn-lock pool: an archive never takes a lifecycle lock on the API pool. */
    projectVmLockPool?: Pick<PgPool, "connect">;
    /** Wake an authorized project's existing computer without delaying the read. */
    wakeProjectRuntime?: (projectId: string) => void;
  } = {},
) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  // Archiving keeps the project's Drive and destroys its idle shared VM; one still in use is left to the reaper.
  const lifecycle = createProjectLifecycle({
    pool,
    freeSubdomains: PROJECT_FREE_SUBDOMAINS,
    lockPool: deps.projectVmLockPool,
    retireCloudRunnerProjectRunners: deps.retireCloudRunnerProjectRunners,
    retireProjectVm: deps.retireProjectVm,
  });
  // Path patterns are matched after Caddy/vite strip `/api`, so they begin
  // with the bare resource segment.
  const projectIdPattern = /^\/projects\/([a-f0-9-]{36})(?:\/|$)/;
  const workspaceRolloutPattern = /^\/projects\/([a-f0-9-]{36})\/workspace-rollout$/;
  const collaboratorsPattern = /^\/projects\/([a-f0-9-]{36})\/collaborators(?:\/|$)/;
  const collaboratorTargetPattern = /^\/projects\/([a-f0-9-]{36})\/collaborators\/([a-f0-9-]{36})(?:\/|$)/;
  const activityPattern = /^\/projects\/([a-f0-9-]{36})\/activity(?:\/|$)/;

  async function loadProjectRow(projectId: string, userId: string | null): Promise<ProjectResponseRow | null> {
    const res = await pool.query<ProjectResponseRow>(
      `SELECT p.id,
              p.team_id,
              p.name,
              p.slug,
              p.description,
              p.visibility,
              p.default_access,
              p.kind,
              p.status,
              p.cover_image_path,
              p.workspace_model_enabled,
              p.marketplace_project_id::text,
              p.created_by,
              u.name AS created_by_name,
              p.created_at,
              p.updated_at,
              p.archived_at,
              pc.role AS collaborator_role,
              (pf.user_id IS NOT NULL) AS is_favorite,
              COALESCE(ds.files_mirror_incomplete, FALSE) AS files_mirror_incomplete
         FROM projects p
         LEFT JOIN users u
           ON u.id = p.created_by
        LEFT JOIN project_collaborators pc
           ON pc.project_id = p.id
          AND pc.user_id = $2
          AND ${effectiveCollaboratorSql("pc", "$2")}
         LEFT JOIN project_favorites pf
           ON pf.project_id = p.id
          AND pf.user_id = $2
         LEFT JOIN project_drive_state ds
           ON ds.project_id = p.id
        WHERE p.id = $1`,
      [projectId, userId],
    );
    return res.rows[0] ?? null;
  }

  async function serializeProject(
    row: ProjectResponseRow,
    ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
  ) {
    // serializeProject is always called downstream of an authorisation gate
    // (either withProjectAccess wrapping the route, or createProject having
    // just inserted the row as this user). Cross-team callers reach here as
    // collaborators or through the legacy hasTaskAsCreator escape hatch, so
    // derive the seed honestly from row.team_id rather than assume isTeamMember=true.
    // That gate already required membership in the project's team.
    const isTeamMember = ctx.teamId != null && row.team_id === ctx.teamId;
    const currentUserRole = deriveProjectAccessRole(
      {
        createdBy: row.created_by,
        visibility: row.visibility,
        defaultAccess: row.default_access,
        collaboratorRole: row.collaborator_role,
        isTeamMember,
        hasProjectTeamMembership: !isTeamMember,
        hasTaskAsCreator: !isTeamMember,
        viewerScope: await loadViewerScope(pool, row.team_id, ctx.userId),
      },
      ctx,
    );
    const collaborators = (await loadProjectCollaboratorSummaries(pool, [row.id])).get(row.id) ?? [];
    return {
      ...row,
      workspace_model_enabled: parseWorkspaceModelEnabled(row.workspace_model_enabled),
      current_user_role: currentUserRole,
      current_user_can_edit: projectCanEdit(currentUserRole),
      collaborators,
    };
  }

  async function listProjects(_req: Request, ctx: AuthContext): Promise<Response> {
    await requireProjectsFlag(pool, ctx.teamId);
    const res = await pool.query<ProjectResponseRow>(
      `SELECT p.id,
              p.team_id,
              p.name,
              p.slug,
              p.description,
              p.visibility,
              p.default_access,
              p.kind,
              p.status,
              p.cover_image_path,
              p.workspace_model_enabled,
              p.marketplace_project_id::text,
              p.created_by,
              u.name AS created_by_name,
              p.created_at,
              p.updated_at,
              p.archived_at,
              pc.role AS collaborator_role,
              (pf.user_id IS NOT NULL) AS is_favorite
         FROM projects p
         LEFT JOIN users u
           ON u.id = p.created_by
        LEFT JOIN project_collaborators pc
           ON pc.project_id = p.id
          AND pc.user_id = $2
          AND ${effectiveCollaboratorSql("pc", "$2")}
         LEFT JOIN project_favorites pf
           ON pf.project_id = p.id
          AND pf.user_id = $2
        WHERE p.team_id = $1
          AND p.status = 'active'
        ORDER BY p.updated_at DESC`,
      [ctx.teamId, ctx.userId],
    );
    const viewerScope = ctx.teamId ? await loadViewerScope(pool, ctx.teamId, ctx.userId) : "own";
    const visibleRows = res.rows.filter((row) =>
      accessRoleAllows(
        deriveProjectAccessRole(
          {
            createdBy: row.created_by,
            visibility: row.visibility,
            defaultAccess: row.default_access,
            collaboratorRole: row.collaborator_role,
            isTeamMember: true,
            hasProjectTeamMembership: true,
            hasTaskAsCreator: false,
            viewerScope,
          },
          ctx,
        ),
        "view",
      ),
    );
    const collaboratorMap = await loadProjectCollaboratorSummaries(
      pool,
      visibleRows.map((row) => row.id),
    );
    const projects = visibleRows.map((row) => {
      const currentUserRole = deriveProjectAccessRole(
        {
          createdBy: row.created_by,
          visibility: row.visibility,
          defaultAccess: row.default_access,
          collaboratorRole: row.collaborator_role,
          isTeamMember: true,
          hasProjectTeamMembership: true,
          hasTaskAsCreator: false,
          viewerScope,
        },
        ctx,
      );
      return {
        ...row,
        workspace_model_enabled: parseWorkspaceModelEnabled(row.workspace_model_enabled),
        current_user_role: currentUserRole,
        current_user_can_edit: projectCanEdit(currentUserRole),
        collaborators: collaboratorMap.get(row.id) ?? [],
      };
    });
    return jsonResponse({ projects });
  }

  async function createProject(req: Request, ctx: AuthContext): Promise<Response> {
    await requireProjectsFlag(pool, ctx.teamId);
    const body = (await readJsonBody<Partial<CreateProjectBody>>(req).catch(() => ({}))) as Partial<CreateProjectBody>;
    const name = normalizeProjectName(body.name);
    const description = validateDescription(body.description ?? null);
    const visibility = body.visibility === undefined ? "team" : validateVisibility(body.visibility);
    const defaultAccess = body.default_access === undefined ? "edit" : validateDefaultAccess(body.default_access);
    const insertedProjectId = await createProjectRow(
      pool,
      // requireProjectsFlag refused a session without a team.
      { teamId: ctx.teamId as string, name, description, visibility, defaultAccess, createdBy: ctx.userId || null },
      { actor: { actorUserId: ctx.userId } },
    );
    const projectPromise = loadProjectRow(insertedProjectId, ctx.userId);
    void projectPromise.catch(() => undefined);
    // The bounded helper lives in the hidden cloud runner module (a throwing stub in the open-source
    // edition); the preparer dep exists only where that edition and config provide one, so it fences the call.
    if (deps.prepareProjectRuntime) {
      await prepareProjectRuntimeBounded(deps.prepareProjectRuntime, insertedProjectId, {
        timeoutMs: deps.projectRuntimePreparationTimeoutMs ?? PROJECT_RUNTIME_PREPARATION_TIMEOUT_MS,
        log,
      });
    }
    const project = await projectPromise;
    if (!project) throw new NotFoundError("project", insertedProjectId);
    return jsonResponse({ project: await serializeProject(project, ctx) }, 201);
  }

  async function getProject(_req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const project = await loadProjectRow(ctx.projectId, ctx.userId);
    if (!project) throw new NotFoundError("project", ctx.projectId);
    deps.wakeProjectRuntime?.(ctx.projectId);

    const stats = await pool.query<{
      file_count: string;
      task_count: string;
      last_updated: string | null;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM project_files WHERE project_id = $1 AND deleted_at IS NULL AND private_chat_id IS NULL) AS file_count,
         (SELECT COUNT(*)::text FROM (SELECT * FROM tasks tasks WHERE ${legacyTaskKindSql("tasks")}) tasks WHERE project_id = $1) AS task_count,
         (SELECT MAX(updated_at)::text
            FROM project_files WHERE project_id = $1 AND deleted_at IS NULL AND private_chat_id IS NULL) AS last_updated`,
      [ctx.projectId],
    );
    const activity = await loadProjectActivity(pool, ctx.projectId);
    const workspaceRollout =
      ctx.userRole === "admin"
        ? serializeWorkspaceRolloutStatus(await loadProjectWorkspaceRolloutState(pool, ctx.projectId))
        : undefined;
    return jsonResponse({
      project: await serializeProject(project, ctx),
      stats: stats.rows[0],
      activity,
      ...(ctx.userRole === "admin" ? { workspace_rollout: workspaceRollout } : {}),
    });
  }

  async function updateProject(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const previous = await loadProjectRow(ctx.projectId, ctx.userId);
    if (!previous) throw new NotFoundError("project", ctx.projectId);
    if (previous.kind === "inbox") {
      throw new ValidationError("the Inbox project cannot be modified via this endpoint");
    }
    const body = (await readJsonBody<Partial<UpdateProjectBody>>(req).catch(() => ({}))) as Partial<UpdateProjectBody>;
    const patch: ProjectRowPatch = {};
    if (body.workspace_model_enabled !== undefined) {
      requireWorkspaceModelFlagAdmin(ctx);
      if (typeof body.workspace_model_enabled !== "boolean") {
        throw new ValidationError("workspace_model_enabled must be a boolean");
      }
      patch.workspaceModelEnabled = body.workspace_model_enabled;
    }
    // A talent working through the Marketplace grant uses the client's project as it is.
    if (ctx.externalTalent !== null && (body.name !== undefined || body.description !== undefined)) {
      throw new ForbiddenError("Only the client's team can rename this project");
    }
    if (body.name !== undefined) patch.name = normalizeProjectName(body.name);
    if (body.description !== undefined) patch.description = validateDescription(body.description);
    if (body.visibility !== undefined) {
      requireProjectOwner(ctx);
      patch.visibility = validateVisibility(body.visibility);
    }
    if (body.default_access !== undefined) {
      requireProjectOwner(ctx);
      patch.defaultAccess = validateDefaultAccess(body.default_access);
    }
    if (body.status !== undefined) {
      requireProjectOwner(ctx);
      patch.status = validateStatus(body.status);
    }
    if (body.cover_image_path !== undefined) {
      const v = body.cover_image_path;
      if (v !== null && typeof v !== "string") {
        throw new ValidationError("cover_image_path must be a string or null");
      }
      if (typeof v === "string" && !/^\/[^\0]+$/.test(v)) {
        throw new ValidationError("cover_image_path must be a root-relative path");
      }
      patch.coverImagePath = v;
    }
    if (Object.keys(patch).length === 0) {
      throw new ValidationError("at least one field required");
    }
    // The one project-row writer (`modules/projects`): it also retires the free subdomains on archive.
    const write = (client: ProjectWorkspaceRolloutClient | PgPool) =>
      writeProjectUpdate(client, lifecycle, ctx.projectId, patch);
    const archives = patch.status === "archived";
    if (patch.workspaceModelEnabled !== undefined) {
      await withProjectWorkspaceModelFlagTransition(
        pool,
        {
          projectId: ctx.projectId,
          enabled: patch.workspaceModelEnabled,
          actor: { kind: "user", userId: ctx.userId },
          beforeProjectLock: archives ? (client) => lifecycle.freeSubdomains.lock(client, ctx.projectId) : undefined,
        },
        write,
      );
    } else if (archives) {
      await inProjectTransaction(lifecycle, { projectId: ctx.projectId, lockFreeSubdomains: true }, write);
    } else {
      await write(pool);
    }
    if (archives && previous.status !== "archived") void lifecycle.retireProjectVm(ctx.projectId);
    const updated = await loadProjectRow(ctx.projectId, ctx.userId);
    if (!updated) throw new NotFoundError("project", ctx.projectId);

    const changedFields: string[] = [];
    if (previous.name !== updated.name) changedFields.push("name");
    if (previous.description !== updated.description) changedFields.push("description");
    if (previous.visibility !== updated.visibility) changedFields.push("visibility");
    if (previous.default_access !== updated.default_access) changedFields.push("default_access");
    if (previous.status !== updated.status) changedFields.push("status");
    if (previous.cover_image_path !== updated.cover_image_path) changedFields.push("cover_image_path");
    if (
      parseWorkspaceModelEnabled(previous.workspace_model_enabled) !==
      parseWorkspaceModelEnabled(updated.workspace_model_enabled)
    ) {
      changedFields.push("workspace_model_enabled");
    }

    if (changedFields.length > 0) {
      const action =
        changedFields.includes("visibility") || changedFields.includes("default_access")
          ? "shared"
          : changedFields.includes("name")
            ? "renamed"
            : "updated";
      const summary =
        action === "shared"
          ? `Changed sharing to ${updated.visibility} (${updated.default_access})`
          : action === "renamed"
            ? `Renamed project to ${updated.name}`
            : `Updated project ${updated.name}`;
      await recordProjectActivity(pool, {
        projectId: ctx.projectId,
        actorUserId: ctx.userId,
        entityKind: action === "shared" ? "share" : "project",
        entityId: ctx.projectId,
        action,
        summary,
        metadata: {
          changed_fields: changedFields,
          from: {
            visibility: previous.visibility,
            default_access: previous.default_access,
            name: previous.name,
            status: previous.status,
          },
          to: {
            visibility: updated.visibility,
            default_access: updated.default_access,
            name: updated.name,
            status: updated.status,
          },
        },
      });
    }

    return jsonResponse({ project: await serializeProject(updated, ctx) });
  }

  async function updateWorkspaceRollout(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    requireWorkspaceRolloutAdmin(ctx);
    const parsedBody = await readJsonBody<unknown>(req).catch(() => {
      throw new ValidationError("request body must be valid JSON");
    });
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      throw new ValidationError("request body must be a JSON object");
    }
    const body = parsedBody as WorkspaceRolloutActionBody;
    const actor = ctx.userId ? { kind: "user" as const, userId: ctx.userId } : { kind: "system" as const };
    let status: ProjectWorkspaceRolloutRow;
    if (body.action === "begin_quiesce") {
      status = await beginProjectWorkspaceQuiesce(pool, {
        projectId: ctx.projectId,
        cohortKey: validateWorkspaceRolloutCohortKey(body.cohort_key),
        resumeOperationId: validateWorkspaceRolloutOperationId(body.operation_id, false),
        actor,
      });
    } else if (body.action === "complete_quiesce") {
      if (body.cohort_key !== undefined) throw new ValidationError("cohort_key is only valid for begin_quiesce");
      const operationId = validateWorkspaceRolloutOperationId(body.operation_id, true);
      if (!operationId) throw new ValidationError("operation_id is required");
      status = await completeProjectWorkspaceQuiesce(pool, {
        projectId: ctx.projectId,
        operationId,
        actor,
      });
    } else if (body.action === "dry_run") {
      if (body.cohort_key !== undefined) throw new ValidationError("cohort_key is only valid for begin_quiesce");
      const operationId = validateWorkspaceRolloutOperationId(body.operation_id, true);
      if (!operationId) throw new ValidationError("operation_id is required");
      const plan = await dryRunWorkspaceProjectRollout({ pool, projectId: ctx.projectId, operationId, actor });
      return jsonResponse({
        workspace_rollout: serializeWorkspaceRolloutStatus(await loadProjectWorkspaceRolloutState(pool, ctx.projectId)),
        dry_run: {
          status: plan.status,
          blockers: plan.blockers,
          plan_fingerprint: plan.planFingerprint,
          manifest_fingerprint: plan.manifestFingerprint,
          summary: plan.summary,
          review: plan.review,
        },
      });
    } else if (body.action === "apply" || body.action === "resume") {
      if (body.cohort_key !== undefined) throw new ValidationError("cohort_key is only valid for begin_quiesce");
      const operationId = validateWorkspaceRolloutOperationId(body.operation_id, true);
      if (!operationId) throw new ValidationError("operation_id is required");
      status = await applyWorkspaceProjectRollout({ pool, projectId: ctx.projectId, operationId, actor });
    } else if (body.action === "rollback") {
      if (body.cohort_key !== undefined) throw new ValidationError("cohort_key is only valid for begin_quiesce");
      const operationId = validateWorkspaceRolloutOperationId(body.operation_id, true);
      if (!operationId) throw new ValidationError("operation_id is required");
      status = await rollbackWorkspaceProjectRollout({ pool, projectId: ctx.projectId, operationId, actor });
    } else {
      throw new ValidationError(
        "action must be one of: begin_quiesce, complete_quiesce, dry_run, apply, resume, rollback",
      );
    }
    return jsonResponse({ workspace_rollout: serializeWorkspaceRolloutStatus(status) });
  }

  async function deleteProject(_req: Request, ctx: ProjectAccessContext): Promise<Response> {
    requireProjectOwner(ctx);
    // v1: soft archive only, through the one archive use case Operations runs too.
    await archiveProject(lifecycle, { projectId: ctx.projectId, actor: { actorUserId: ctx.userId } });
    return new Response(null, { status: 204 });
  }

  async function listCollaborators(_req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const collaborators = (await loadProjectCollaboratorSummaries(pool, [ctx.projectId])).get(ctx.projectId) ?? [];
    return jsonResponse({ collaborators });
  }

  async function addCollaborator(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    requireProjectOwner(ctx);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = validateUuid(body.user_id, "user_id");
    const role = body.role === undefined ? "editor" : body.role;
    if (role !== "editor" && role !== "viewer") throw new ValidationError("role must be one of: editor, viewer");

    const project = await loadProjectRow(ctx.projectId, ctx.userId);
    if (!project) throw new NotFoundError("project", ctx.projectId);

    await addProjectCollaborator(pool, {
      projectId: ctx.projectId,
      projectTeamId: ctx.projectTeamId,
      projectCreatedBy: project.created_by,
      userId,
      role,
      actorUserId: ctx.userId,
    });
    const collaborators = (await loadProjectCollaboratorSummaries(pool, [ctx.projectId])).get(ctx.projectId) ?? [];
    return jsonResponse({ collaborators });
  }

  async function updateCollaborator(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    requireProjectOwner(ctx);
    const targetUserId = new URL(req.url).pathname.match(collaboratorTargetPattern)?.[2];
    if (!targetUserId) throw new NotFoundError("collaborator", "");
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const role = body.role;
    if (role !== "editor" && role !== "viewer") {
      throw new ValidationError("role must be one of: editor, viewer");
    }
    // A role the owner sets for a teammate is their share. A talent outside the team keeps the
    // Marketplace row: a manual share opens nothing outside the team, so it would revoke them.
    const res = await pool.query<{ user_id: string }>(
      `UPDATE project_collaborators pc
          SET role = $3, added_by = $4, updated_at = NOW(),
              source = CASE WHEN ${teamMembershipSql("$5::uuid", "pc.user_id")} THEN 'manual' ELSE pc.source END
        WHERE pc.project_id = $1 AND pc.user_id = $2
      RETURNING pc.user_id`,
      [ctx.projectId, targetUserId, role, ctx.userId, ctx.projectTeamId],
    );
    if (!res.rows[0]) throw new NotFoundError("collaborator", targetUserId);
    await recordProjectActivity(pool, {
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
      entityKind: "share",
      entityId: ctx.projectId,
      action: "permission_changed",
      summary: `Changed collaborator access to ${role}`,
      metadata: { user_id: targetUserId, role },
    });
    const collaborators = (await loadProjectCollaboratorSummaries(pool, [ctx.projectId])).get(ctx.projectId) ?? [];
    return jsonResponse({ collaborators });
  }

  async function deleteCollaborator(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    requireProjectOwner(ctx);
    const targetUserId = new URL(req.url).pathname.match(collaboratorTargetPattern)?.[2];
    if (!targetUserId) throw new NotFoundError("collaborator", "");
    const project = await loadProjectRow(ctx.projectId, ctx.userId);
    if (!project) throw new NotFoundError("project", ctx.projectId);
    if (project.created_by === targetUserId) {
      throw new ValidationError("cannot remove the project owner");
    }
    const member = await pool.query(`SELECT 1 FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [
      ctx.projectId,
      targetUserId,
    ]);
    const removal = { projectId: ctx.projectId, userId: targetUserId };
    if (!member.rows[0]) {
      // The owner's retry after the delete landed but the last sweep failed: the
      // member is gone, its chats may not be. Finish them. With no chats here there
      // is nothing to finish: not found, and the project computer and its preview
      // are left alone.
      if (!(await hasMemberChats(pool, removal))) throw new NotFoundError("collaborator", targetUserId);
      await evictRemovedMemberChats(pool, removal, deps.evictChatSessions, deps.stopProjectPreview, deps.browser);
      const collaborators = (await loadProjectCollaboratorSummaries(pool, [ctx.projectId])).get(ctx.projectId) ?? [];
      return jsonResponse({ collaborators });
    }
    // Stop the member's chats first: when one cannot be stopped this throws and
    // the member stays, so the owner can retry; nothing runs on unnoticed.
    await evictRemovedMemberChats(pool, removal, deps.evictChatSessions, deps.stopProjectPreview, deps.browser);
    // Group chats belong to the team, not the project: the member keeps their groups here and
    // loses only the project's agent runs and files, which follow project access.
    const removed = await pool.query<{ user_id: string }>(
      `DELETE FROM project_collaborators
        WHERE project_id = $1 AND user_id = $2
    RETURNING user_id`,
      [ctx.projectId, targetUserId],
    );
    if (!removed.rows[0]) throw new NotFoundError("collaborator", targetUserId);
    // Recorded with the delete, so a failed last sweep never loses the removal from the activity log.
    await recordProjectActivity(pool, {
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
      entityKind: "share",
      entityId: ctx.projectId,
      action: "permission_changed",
      summary: "Removed collaborator access",
      metadata: { user_id: targetUserId },
    });
    // A chat the member started between the first sweep and the delete would
    // run on; with the role gone no turn can start in any of their chats in
    // this project, their own included, so one more sweep ends it.
    await evictRemovedMemberChats(pool, removal, deps.evictChatSessions, deps.stopProjectPreview, deps.browser);
    const collaborators = (await loadProjectCollaboratorSummaries(pool, [ctx.projectId])).get(ctx.projectId) ?? [];
    return jsonResponse({ collaborators });
  }

  async function getActivity(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const url = new URL(req.url);
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw === null ? 25 : parseProjectTasksLimit(limitRaw);
    return jsonResponse({ activity: await loadProjectActivity(pool, ctx.projectId, limit) });
  }

  /**
   * GET /projects/:id/tasks — list tasks belonging to a project.
   *
   * Auth: `withProjectAccess` verifies the caller is a member of the
   * project's team. `taskStore.list({ projectId, teamId })` double-scopes
   * by team to defend against a stale `ctx.projectId` vs. a cross-team
   * task row (defense in depth; the project-access middleware already
   * rejects cross-team project ids).
   *
   * Shape: same `TaskWithLatestRun` as `GET /tasks`, so the UI's existing
   * `TaskListSchema` + `serverToTask` round-trip unchanged.
   *
   * Pagination: `?limit=1..200` (default 50), plus up to 200 of the caller's
   * starred chats older than that page. Orphan tasks with null
   * project_id never match — they live in the auto-Inbox project via its
   * own id, not via null.
   */
  async function listProjectTasks(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    if (!taskStore) {
      throw new ValidationError("task store not configured");
    }
    const url = new URL(req.url);
    const limit = parseProjectTasksLimit(url.searchParams.get("limit"));

    // Scoped by project, not the viewer's team: the owner and a collaborator from
    // another team must see the same chats. A talent on the Marketplace grant alone
    // sees only their task's chats, so the viewer predicate (and its scope) applies,
    // read through their task's chats rather than every chat of the client's project.
    // The caller's starred chats ride along even when they are older than the page,
    // so a star keeps its chat in the list.
    const viewerScope =
      ctx.externalTalent !== null
        ? {
            viewer: { userId: ctx.userId, userRole: ctx.userRole, teamId: ctx.teamId, teamRole: ctx.teamRole },
            marketplaceTalentOf: ctx.userId,
          }
        : {};
    const [page, starred] = await Promise.all([
      taskStore.list({ projectId: ctx.projectId, limit, ...viewerScope }),
      taskStore.list({
        projectId: ctx.projectId,
        pinnedBy: ctx.userId,
        limit: PROJECT_TASKS_MAX_LIMIT,
        ...viewerScope,
      }),
    ]);
    const pageIds = new Set(page.map((task) => task.id));
    const tasks = [...page, ...starred.filter((task) => !pageIds.has(task.id))];
    // Stars are the caller's own: the same chat can be starred for one
    // collaborator and not for another.
    const pinnedTaskIds = await loadPinnedTaskIds(
      pool,
      tasks.map((task) => task.id),
      ctx.userId,
    );
    return jsonResponse({
      tasks: tasks.map((task) => ({ ...withoutPreviewBookkeeping(task), pinned: pinnedTaskIds.has(task.id) })),
    });
  }

  return {
    listProjects,
    createProject,
    getProject: withProjectAccess(projectIdFromPath(projectIdPattern))(getProject),
    updateWorkspaceRollout: withProjectAccess(
      projectIdFromPath(workspaceRolloutPattern),
      "edit",
    )(updateWorkspaceRollout),
    updateProject: withProjectAccess(projectIdFromPath(projectIdPattern), "edit")(updateProject),
    deleteProject: withProjectAccess(projectIdFromPath(projectIdPattern), "edit")(deleteProject),
    listProjectTasks: withProjectAccess(projectIdFromPath(projectIdPattern))(listProjectTasks),
    listCollaborators: withProjectAccess(projectIdFromPath(collaboratorsPattern))(listCollaborators),
    addCollaborator: withProjectAccess(projectIdFromPath(collaboratorsPattern), "edit")(addCollaborator),
    updateCollaborator: withProjectAccess(projectIdFromPath(collaboratorTargetPattern), "edit")(updateCollaborator),
    deleteCollaborator: withProjectAccess(projectIdFromPath(collaboratorTargetPattern), "edit")(deleteCollaborator),
    getActivity: withProjectAccess(projectIdFromPath(activityPattern))(getActivity),
  };
}
