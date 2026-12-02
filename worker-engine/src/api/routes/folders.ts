/**
 * Folders CRUD routes — FINAL-PLAN §3.3.2.
 *
 *   GET    /api/projects/:project_id/folders?parent_folder_id=…  — list
 *   POST   /api/projects/:project_id/folders                     — create
 *   PATCH  /api/folders/:folder_id                               — update
 *   DELETE /api/folders/:folder_id                               — soft-delete
 *   POST   /api/folders/:folder_id/restore                       — undo that delete
 *
 * All routes feature-flag-gated + team-scoped. Folder-scoped operations
 * (PATCH, DELETE) resolve `folder_id → project_id` so they can share the
 * standard `withProjectAccess` guard.
 */

import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  type ProjectIdResolver,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { restampSubtreeSourcePaths } from "@/project-files/agent-project-file-organize.ts";
import {
  listDriveExpectedPaths,
  openFilesWrite,
  renameFilesRowThen,
  resolveFolderChildDrivePath,
} from "@/project-files/drive-write-through.ts";
import { deleteProjectFolderTree, restoreProjectFolderTree } from "@/project-files/project-folder-tree.ts";
import { requireProjectItemNameFree, writeProjectItemName } from "@/project-files/project-item-name-taken.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { refuseExternalTalentDelete } from "@/projects/external-talent-access.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isSafePathSegment } from "@/workspace-rollout/workspace-project-files-projection.ts";
import { withProjectWorkspaceRolloutMutationFence } from "./workspace-rollout-mutation-fence.ts";

// ────────────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────────────

/** Exported for unit tests. */
export function validateFolderName(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("name must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("name must be non-empty");
  if (trimmed.length > 120) throw new ValidationError("name must be ≤120 characters");
  // A folder name every chat must project onto its computer: `a\b` or `..` would stop them all.
  if (!isSafePathSegment(trimmed)) throw new ValidationError("name must not be . or .. or contain / or \\");
  return trimmed;
}

function validateOptionalUuid(raw: unknown, field: string): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string or null`);
  if (!/^[a-f0-9-]{36}$/.test(raw)) throw new ValidationError(`${field} must be a UUID`);
  return raw;
}

/**
 * Translate the `parent_folder_id` query param for `GET …/folders` into a
 * SQL WHERE fragment + parameter to bind. Exported for unit tests.
 *
 * - absent (`null` — param not provided) → no filter; return every folder
 *   in the project. This is what ProjectPage / ProjectCanvas want so the
 *   full folder tree hydrates on reload (Codex /review — 2026-04-22).
 * - `"null"` / `""` → explicit root filter (`parent_folder_id IS NULL`).
 * - UUID string → filter to that parent's direct children.
 *
 * `where` uses the literal `$N` so the caller can substitute the next
 * available param index (avoids leaking parameter-binding state here).
 */
export function resolveFolderParentFilter(parentRaw: string | null): {
  where: string;
  boundParam: string | null;
} {
  if (parentRaw === null) return { where: "", boundParam: null };
  if (parentRaw === "" || parentRaw.toLowerCase() === "null") {
    return { where: " AND parent_folder_id IS NULL", boundParam: null };
  }
  const parentFolderId = validateOptionalUuid(parentRaw, "parent_folder_id");
  return { where: " AND parent_folder_id = $N", boundParam: parentFolderId };
}

// ────────────────────────────────────────────────────────────────────
// Route handlers
// ────────────────────────────────────────────────────────────────────

export function createFoldersRoutes(pool: PgPool) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);

  // Patterns match the post-strip path (Caddy + vite strip `/api`).
  const listPattern = /^\/projects\/([a-f0-9-]{36})\/folders/;
  const folderPattern = /^\/folders\/([a-f0-9-]{36})(?:\/|$)/;

  // Resolves the id only; authorization stays in withProjectAccess (see `projectIdFromFileId`).
  const projectIdFromFolderPath: ProjectIdResolver = async (req) => {
    const m = new URL(req.url).pathname.match(folderPattern);
    const folderId = m?.[1];
    if (!folderId) return null;
    const res = await pool.query<{ project_id: string }>(
      `SELECT pf.project_id
       FROM project_folders pf
       WHERE pf.id = $1 AND pf.deleted_at IS NULL`,
      [folderId],
    );
    return res.rows[0]?.project_id ?? null;
  };

  /** Restore resolves a deleted folder; every other folder route resolves only live ones. */
  const projectIdFromDeletedFolderPath: ProjectIdResolver = async (req, ctx) => {
    if (!ctx.teamId) return null;
    const folderId = new URL(req.url).pathname.match(folderPattern)?.[1];
    if (!folderId) return null;
    const res = await pool.query<{ project_id: string }>(
      `SELECT pf.project_id
       FROM project_folders pf
       JOIN projects p ON pf.project_id = p.id
       WHERE pf.id = $1 AND p.team_id = $2 AND pf.deleted_at IS NOT NULL`,
      [folderId, ctx.teamId],
    );
    return res.rows[0]?.project_id ?? null;
  };

  // ── GET /api/projects/:project_id/folders?parent_folder_id=…
  //
  // Param absent → every folder in the project (flat list, UI builds the
  // tree in memory). Param present (UUID or the literal "null"/empty) →
  // filter by that parent. Before Codex /review — 2026-04-22 the absent
  // case filtered `parent_folder_id IS NULL`, which meant ProjectPage /
  // ProjectCanvas hydrated only root-level folders and lost every nested
  // folder on reload.
  async function listFolders(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const parentRaw = new URL(req.url).searchParams.get("parent_folder_id");
    const filter = resolveFolderParentFilter(parentRaw);
    const params: unknown[] = [ctx.projectId];
    let whereParent = filter.where;
    if (filter.boundParam) {
      params.push(filter.boundParam);
      whereParent = whereParent.replace("$N", `$${params.length}`);
    }

    const res = await pool.query(
      `SELECT id, project_id, parent_folder_id, name, description, sort_order,
              share_token, created_by, created_at, updated_at, deleted_at
       FROM project_folders
       WHERE project_id = $1 AND deleted_at IS NULL${whereParent}
       ORDER BY sort_order ASC, created_at ASC`,
      params,
    );
    return jsonResponse({ folders: res.rows });
  }

  // ── POST /api/projects/:project_id/folders
  async function createFolder(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const name = validateFolderName(body.name);
    const parentFolderId = validateOptionalUuid(body.parent_folder_id, "parent_folder_id");
    const description =
      body.description == null
        ? null
        : typeof body.description === "string"
          ? body.description.trim() || null
          : (() => {
              throw new ValidationError("description must be string or null");
            })();

    // If parent is given, confirm it lives in the same project (otherwise
    // someone could nest a folder across projects).
    if (parentFolderId !== null) {
      const check = await pool.query<{ project_id: string }>(
        `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
        [parentFolderId],
      );
      const parent = check.rows[0];
      if (!parent || parent.project_id !== ctx.projectId) {
        throw new NotFoundError("parent_folder", parentFolderId);
      }
    }

    await using filesWrite = await openFilesWrite(ctx.projectId);

    const nameTarget = { projectId: ctx.projectId, kind: "folder", name, parentFolderId } as const;
    // Before the Drive: a taken name must not leave a second directory there.
    await requireProjectItemNameFree(pool, nameTarget);
    const drive = filesWrite.drive;
    if (drive)
      await drive.apply([
        { kind: "make_directory", path: await resolveFolderChildDrivePath(pool, ctx.projectId, parentFolderId, name) },
      ]);
    const res = await writeProjectItemName(pool, nameTarget, () =>
      pool.query(
        `INSERT INTO project_folders (project_id, parent_folder_id, name, description, created_by)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, project_id, parent_folder_id, name, description, sort_order,
                     share_token, created_by, created_at, updated_at, deleted_at`,
        [ctx.projectId, parentFolderId, name, description, ctx.userId || null],
      ),
    );
    await recordProjectActivity(pool, {
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
      entityKind: "folder",
      entityId: res.rows[0]?.id as string,
      action: "created",
      summary: `Created folder ${name}`,
      metadata: { parent_folder_id: parentFolderId },
    });
    return jsonResponse({ folder: res.rows[0] }, 201);
  }

  // ── PATCH /api/folders/:folder_id
  async function updateFolder(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const sets: string[] = [];
    const params: unknown[] = [];

    if (body.name !== undefined) {
      params.push(validateFolderName(body.name));
      sets.push(`name = $${params.length}`);
    }
    if (body.description !== undefined) {
      const v = body.description;
      if (v !== null && typeof v !== "string") {
        throw new ValidationError("description must be a string or null");
      }
      const trimmedDesc = typeof v === "string" ? v.trim() || null : v;
      if (typeof trimmedDesc === "string" && trimmedDesc.length > 2000)
        throw new ValidationError("description must be ≤2000 characters");
      params.push(trimmedDesc);
      sets.push(`description = $${params.length}`);
    }
    if (body.parent_folder_id !== undefined) {
      const newParent = validateOptionalUuid(body.parent_folder_id, "parent_folder_id");
      // Same-project constraint for reparenting.
      if (newParent !== null) {
        const check = await pool.query<{ project_id: string }>(
          `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
          [newParent],
        );
        if (!check.rows[0] || check.rows[0].project_id !== ctx.projectId) {
          throw new NotFoundError("parent_folder", newParent);
        }
      }
      params.push(newParent);
      sets.push(`parent_folder_id = $${params.length}`);
    }
    if (body.sort_order !== undefined) {
      if (!Number.isInteger(body.sort_order)) {
        throw new ValidationError("sort_order must be an integer");
      }
      params.push(body.sort_order);
      sets.push(`sort_order = $${params.length}`);
    }
    if (sets.length === 0) throw new ValidationError("at least one field required");

    const folderId = new URL(req.url).pathname.match(folderPattern)?.[1];
    if (!folderId) throw new NotFoundError("folder", "");
    params.push(folderId);
    params.push(ctx.projectId);

    const before = await pool.query<{ name: string; parent_folder_id: string | null }>(
      `SELECT name, parent_folder_id FROM project_folders WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
      [folderId, ctx.projectId],
    );
    await using filesWrite = await openFilesWrite(ctx.projectId);
    const drive = filesWrite.drive;
    const current = before.rows[0];
    // A rename or move onto a name its parent already holds is the person's to fix, not a 500.
    const nameTarget = {
      projectId: ctx.projectId,
      kind: "folder" as const,
      name: body.name !== undefined ? validateFolderName(body.name) : (current?.name ?? ""),
      parentFolderId:
        body.parent_folder_id !== undefined
          ? validateOptionalUuid(body.parent_folder_id, "parent_folder_id")
          : (current?.parent_folder_id ?? null),
      itemId: folderId,
    };
    // Before the Drive: a taken name is refused before anything is renamed there.
    if (current && (body.name !== undefined || body.parent_folder_id !== undefined)) {
      await requireProjectItemNameFree(pool, nameTarget);
    }
    let driveRename: { from: string; to: string } | null = null;
    if (drive && current && (body.name !== undefined || body.parent_folder_id !== undefined)) {
      const from = await resolveFolderChildDrivePath(pool, ctx.projectId, current.parent_folder_id, current.name);
      const to = await resolveFolderChildDrivePath(
        pool,
        ctx.projectId,
        body.parent_folder_id !== undefined
          ? validateOptionalUuid(body.parent_folder_id, "parent_folder_id")
          : current.parent_folder_id,
        body.name !== undefined ? validateFolderName(body.name) : current.name,
      );
      if (from !== to) driveRename = { from, to };
    }
    const update = async (queryable: Pick<PgPool, "query">) => {
      const updated = await writeProjectItemName(pool, nameTarget, () =>
        queryable.query(
          `UPDATE project_folders SET ${sets.join(", ")} WHERE id = $${params.length - 1} AND project_id = $${params.length} AND deleted_at IS NULL
           RETURNING id, project_id, parent_folder_id, name, description, sort_order,
                     share_token, created_by, created_at, updated_at, deleted_at`,
          params,
        ),
      );
      if (!updated.rows[0]) throw new NotFoundError("folder", folderId);
      // Every file below keeps its saved workspace path in metadata.source_path;
      // move it with the folder, as the agent's rename and move do. A stale one
      // made the agent's delete miss the moved file and the mirror bring it back.
      if (body.name !== undefined || body.parent_folder_id !== undefined) {
        await restampSubtreeSourcePaths(queryable, ctx.projectId, folderId);
      }
      return updated;
    };
    const res =
      drive && driveRename
        ? await renameFilesRowThen(pool, drive, ctx.projectId, driveRename, update, () =>
            listDriveExpectedPaths(pool, ctx.projectId, folderId),
          )
        : await update(pool);
    const previous = before.rows[0];
    if (previous) {
      const renamed = previous.name !== res.rows[0]?.name;
      const moved = previous.parent_folder_id !== res.rows[0]?.parent_folder_id;
      await recordProjectActivity(pool, {
        projectId: ctx.projectId,
        actorUserId: ctx.userId,
        entityKind: "folder",
        entityId: folderId,
        action: moved ? "moved" : renamed ? "renamed" : "updated",
        summary: moved
          ? `Moved folder ${res.rows[0]?.name ?? previous.name}`
          : renamed
            ? `Renamed folder to ${res.rows[0]?.name ?? previous.name}`
            : `Updated folder ${res.rows[0]?.name ?? previous.name}`,
        metadata: {
          from_parent_folder_id: previous.parent_folder_id,
          to_parent_folder_id: res.rows[0]?.parent_folder_id ?? null,
        },
      });
    }
    return jsonResponse({ folder: res.rows[0] });
  }

  // ── DELETE /api/folders/:folder_id  (soft)
  //
  // Soft-deletes the folder AND every descendant (folders + files) through
  // `deleteProjectFolderTree`, the same path the agent's delete_folder uses.
  async function deleteFolder(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    refuseExternalTalentDelete(ctx);
    const folderId = new URL(req.url).pathname.match(folderPattern)?.[1];
    if (!folderId) throw new NotFoundError("folder", "");
    const folder = await pool.query<{ name: string }>(
      `SELECT name FROM project_folders WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
      [folderId, ctx.projectId],
    );
    if (!folder.rows[0]) throw new NotFoundError("folder", folderId);
    await using filesWrite = await openFilesWrite(ctx.projectId);
    await deleteProjectFolderTree(pool, {
      projectId: ctx.projectId,
      folderId,
      drive: filesWrite.drive,
      expectedFingerprint: null,
    });
    if (folder.rows[0]) {
      await recordProjectActivity(pool, {
        projectId: ctx.projectId,
        actorUserId: ctx.userId,
        entityKind: "folder",
        entityId: folderId,
        action: "deleted",
        summary: `Deleted folder ${folder.rows[0].name}`,
      });
    }
    // Cascade soft-delete hits project_files too → catalog shape changes.
    invalidateProjectContext(ctx.projectId);
    return new Response(null, { status: 204 });
  }

  // ── POST /api/folders/:folder_id/restore   body: { expected_deleted_at }
  //
  // Undoes one folder delete: the folder and exactly the rows that delete took,
  // through `restoreProjectFolderTree`, the same path the agent's restore_folder uses.
  async function restoreFolder(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const folderId = new URL(req.url).pathname.match(folderPattern)?.[1];
    if (!folderId) throw new NotFoundError("folder", "");
    // The same tombstone receipt a file restore requires: only the deletion the caller saw comes back.
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const expectedDeletedAt = body.expected_deleted_at;
    if (typeof expectedDeletedAt !== "string" || expectedDeletedAt.length === 0 || expectedDeletedAt.length > 80) {
      throw new ValidationError("expected_deleted_at must be a non-empty timestamp");
    }
    await using filesWrite = await openFilesWrite(ctx.projectId);
    const restored = await restoreProjectFolderTree(pool, {
      projectId: ctx.projectId,
      folderId,
      expectedDeletedAt,
      drive: filesWrite.drive,
    });
    await recordProjectActivity(pool, {
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
      entityKind: "folder",
      entityId: folderId,
      action: "updated",
      summary: `Restored folder ${restored.name}`,
    });
    invalidateProjectContext(ctx.projectId);
    return jsonResponse({
      folder_id: folderId,
      restored_folders: restored.restoredFolders,
      restored_files: restored.restoredFiles,
    });
  }

  // Listing + create resolve project_id from the path; update/delete
  // resolve it by folder_id → project_id lookup.
  return {
    listFolders: withProjectAccess(projectIdFromPath(listPattern))(listFolders),
    createFolder: withProjectAccess(
      projectIdFromPath(listPattern),
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, createFolder)),
    updateFolder: withProjectAccess(
      projectIdFromFolderPath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, updateFolder)),
    deleteFolder: withProjectAccess(
      projectIdFromFolderPath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, deleteFolder)),
    restoreFolder: withProjectAccess(
      projectIdFromDeletedFolderPath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, restoreFolder)),
  };
}
