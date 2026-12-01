/**
 * Canvas items routes — FINAL-PLAN §3.3.5 (T2.5).
 *
 *   GET    /api/projects/:project_id/canvas/items      — list
 *   POST   /api/projects/:project_id/canvas/items      — pin (create)
 *   PATCH  /api/canvas/items/:id                       — move/resize/rotate/lock
 *   DELETE /api/canvas/items/:id                       — unpin
 *
 * `project_canvas_items` rows are polymorphic across `item_kind ∈
 * {file, folder, task_artifact}` with `UNIQUE (project_id, item_kind, item_id)`
 * (migration 056). Orphan-cleanup triggers handle deletes of the underlying
 * file / folder / run, so DELETE here is unpin-only.
 *
 * All routes feature-flag-gated + team-scoped via `withProjectAccess`.
 * The PATCH/DELETE flows resolve `id → project_id` so they can share the
 * same guard as the listing endpoints.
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
import { NotFoundError, ValidationError } from "@/shared/errors.ts";

const VALID_KINDS = new Set(["file", "folder", "task_artifact"]);

const SELECT_COLUMNS = `id, project_id, item_kind, item_id,
  x, y, w, h, z, rotation, locked, created_at, updated_at`;

function validateUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[a-f0-9-]{36}$/.test(raw)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return raw;
}

function validateKind(raw: unknown): string {
  if (typeof raw !== "string" || !VALID_KINDS.has(raw)) {
    throw new ValidationError(`item_kind must be one of: ${[...VALID_KINDS].join(", ")}`);
  }
  return raw;
}

function validateFiniteNumber(raw: unknown, field: string): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new ValidationError(`${field} must be a finite number`);
  return n;
}

function validatePositiveNumber(raw: unknown, field: string): number {
  const n = validateFiniteNumber(raw, field);
  if (n <= 0) throw new ValidationError(`${field} must be > 0`);
  return n;
}

export function createCanvasItemsRoutes(pool: PgPool) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);

  // Patterns match the post-strip path (Caddy + vite strip `/api`).
  const listPattern = /^\/projects\/([a-f0-9-]{36})\/canvas\/items/;
  const itemPattern = /^\/canvas\/items\/([a-f0-9-]{36})(?:\/|$)/;

  // Resolves the id only; authorization stays in withProjectAccess (see `projectIdFromFileId`).
  const projectIdFromItemPath: ProjectIdResolver = async (req) => {
    const m = new URL(req.url).pathname.match(itemPattern);
    const itemId = m?.[1];
    if (!itemId) return null;
    const res = await pool.query<{ project_id: string }>(
      `SELECT ci.project_id
       FROM project_canvas_items ci
       WHERE ci.id = $1`,
      [itemId],
    );
    return res.rows[0]?.project_id ?? null;
  };

  function itemIdFromUrl(req: Request): string {
    const m = new URL(req.url).pathname.match(itemPattern);
    if (!m?.[1]) throw new NotFoundError("canvas_item", "");
    return m[1];
  }

  // ── GET /api/projects/:project_id/canvas/items ────────────────────────
  async function listItems(_req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const res = await pool.query(
      `SELECT ${SELECT_COLUMNS} FROM project_canvas_items
       WHERE project_id = $1
       ORDER BY z ASC, created_at ASC`,
      [ctx.projectId],
    );
    return jsonResponse({ items: res.rows });
  }

  // ── POST /api/projects/:project_id/canvas/items ───────────────────────
  async function pinItem(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const itemKind = validateKind(body.item_kind);
    const itemId = validateUuid(body.item_id, "item_id");
    const x = validateFiniteNumber(body.x, "x");
    const y = validateFiniteNumber(body.y, "y");
    const w = body.w === undefined ? 240 : validatePositiveNumber(body.w, "w");
    const h = body.h === undefined ? 180 : validatePositiveNumber(body.h, "h");
    const z = body.z === undefined ? 0 : Math.trunc(validateFiniteNumber(body.z, "z"));
    const rotation = body.rotation === undefined ? 0 : validateFiniteNumber(body.rotation, "rotation");
    const locked = body.locked === true;

    // Verify the underlying item belongs to this project before pinning,
    // so we never end up with cross-project canvas references.
    if (itemKind === "file") {
      const r = await pool.query<{ project_id: string; parent_folder_id: string | null }>(
        `SELECT project_id, parent_folder_id FROM project_files WHERE id = $1 AND deleted_at IS NULL AND private_chat_id IS NULL`,
        [itemId],
      );
      if (!r.rows[0] || r.rows[0].project_id !== ctx.projectId) {
        throw new NotFoundError("file", itemId);
      }
      // A folder-contained file cannot be a root-canvas tile — the UI
      // already enforces this in composePlacements; refuse here so the
      // invariant is persisted at write time instead of only rendered
      // (Codex /review — 2026-04-22, round-30).
      if (r.rows[0].parent_folder_id !== null) {
        throw new ValidationError("cannot pin a folder-contained file to the root canvas");
      }
    } else if (itemKind === "folder") {
      const r = await pool.query<{ project_id: string }>(
        `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
        [itemId],
      );
      if (!r.rows[0] || r.rows[0].project_id !== ctx.projectId) {
        throw new NotFoundError("folder", itemId);
      }
    } else {
      // task_artifact → run.id, scoped via tasks.project_id.
      const r = await pool.query<{ project_id: string | null }>(
        `SELECT t.project_id
         FROM runs r
         JOIN tasks t ON r.task_id = t.id
         WHERE r.id = $1`,
        [itemId],
      );
      if (!r.rows[0] || r.rows[0].project_id !== ctx.projectId) {
        throw new NotFoundError("task_artifact", itemId);
      }
    }

    const insert = await pool.query(
      `INSERT INTO project_canvas_items
         (project_id, item_kind, item_id, x, y, w, h, z, rotation, locked)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (project_id, item_kind, item_id)
         DO UPDATE SET x = EXCLUDED.x, y = EXCLUDED.y, w = EXCLUDED.w,
                       h = EXCLUDED.h, z = EXCLUDED.z, rotation = EXCLUDED.rotation,
                       locked = EXCLUDED.locked
       RETURNING ${SELECT_COLUMNS}`,
      [ctx.projectId, itemKind, itemId, x, y, w, h, z, rotation, locked],
    );
    // Pin changes which file ids agents see in `pinned_file_ids` —
    // flush so the next run doesn't read stale pins.
    if (itemKind === "file") invalidateProjectContext(ctx.projectId);
    return jsonResponse({ item: insert.rows[0] }, 201);
  }

  // ── PATCH /api/canvas/items/:id ───────────────────────────────────────
  async function patchItem(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const itemId = itemIdFromUrl(req);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const sets: string[] = [];
    const params: unknown[] = [];

    if (body.x !== undefined) {
      params.push(validateFiniteNumber(body.x, "x"));
      sets.push(`x = $${params.length}`);
    }
    if (body.y !== undefined) {
      params.push(validateFiniteNumber(body.y, "y"));
      sets.push(`y = $${params.length}`);
    }
    if (body.w !== undefined) {
      params.push(validatePositiveNumber(body.w, "w"));
      sets.push(`w = $${params.length}`);
    }
    if (body.h !== undefined) {
      params.push(validatePositiveNumber(body.h, "h"));
      sets.push(`h = $${params.length}`);
    }
    if (body.z !== undefined) {
      params.push(Math.trunc(validateFiniteNumber(body.z, "z")));
      sets.push(`z = $${params.length}`);
    }
    if (body.rotation !== undefined) {
      params.push(validateFiniteNumber(body.rotation, "rotation"));
      sets.push(`rotation = $${params.length}`);
    }
    if (body.locked !== undefined) {
      if (typeof body.locked !== "boolean") throw new ValidationError("locked must be a boolean");
      params.push(body.locked);
      sets.push(`locked = $${params.length}`);
    }
    if (sets.length === 0) throw new ValidationError("at least one field required");

    params.push(itemId, ctx.projectId);
    const res = await pool.query(
      `UPDATE project_canvas_items SET ${sets.join(", ")}
       WHERE id = $${params.length - 1} AND project_id = $${params.length}
       RETURNING ${SELECT_COLUMNS}`,
      params,
    );
    const updated = res.rows[0];
    if (!updated) throw new NotFoundError("canvas_item", itemId);
    return jsonResponse({ item: updated });
  }

  // ── DELETE /api/canvas/items/:id ──────────────────────────────────────
  async function unpinItem(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const itemId = itemIdFromUrl(req);
    // Fetch kind before DELETE so we can skip the invalidate for
    // folder/task_artifact pins (those don't appear in pinned_file_ids).
    const kindRow = await pool.query<{ item_kind: string }>(
      `SELECT item_kind FROM project_canvas_items WHERE id = $1 AND project_id = $2`,
      [itemId, ctx.projectId],
    );
    await pool.query(`DELETE FROM project_canvas_items WHERE id = $1 AND project_id = $2`, [itemId, ctx.projectId]);
    if (kindRow.rows[0]?.item_kind === "file") invalidateProjectContext(ctx.projectId);
    return new Response(null, { status: 204 });
  }

  return {
    listItems: withProjectAccess(projectIdFromPath(listPattern))(listItems),
    // pin / patch / unpin mutate shared canvas layout — viewers must not be
    // able to rearrange or delete other collaborators' work (Codex /review
    // round-8 — 2026-04-22).
    pinItem: withProjectAccess(projectIdFromPath(listPattern), "edit")(pinItem),
    patchItem: withProjectAccess(projectIdFromItemPath, "edit")(patchItem),
    unpinItem: withProjectAccess(projectIdFromItemPath, "edit")(unpinItem),
  };
}

// Exported for tests.
export { validateFiniteNumber, validateKind, validatePositiveNumber };
