/**
 * Which legacy run a gallery item may show or copy.
 *
 * A submitted URL is caller-controlled, and a run found by its task id carries
 * no ownership check. Its artifact then ends up somewhere public: the
 * screenshot at `/artifacts/gallery/<itemId>.jpg`, the frozen copy made on
 * approval, or a clone into another user's workspace. So every run a gallery
 * item uses must pass `requireArtifactRootViewer` — the gate the static
 * `/artifacts/<runId>` route enforces — for the user who put the item in the
 * gallery: the submitter, else the admin who added it. No such user (missing,
 * disabled, or neither column set) means no run. Every check fails closed.
 *
 * The raw run lookup stays private to this module so no caller can resolve a
 * run without the gate.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireArtifactRootViewer } from "@/api/middleware/require-owner.ts";
import type { PgPool } from "@/db/pool.ts";

/** Extract a task ID from a studio URL like /tasks/{uuid} */
export function extractTaskIdFromUrl(pageUrl: string): string | null {
  try {
    const url = new URL(pageUrl);
    const match = url.pathname.match(/^\/tasks\/([0-9a-f-]{36})$/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Extract a gallery item ID from a showcase URL like /showcase/{uuid} */
export function extractShowcaseIdFromUrl(pageUrl: string): string | null {
  try {
    const url = new URL(pageUrl);
    const match = url.pathname.match(/^\/showcase\/([0-9a-f-]{36})$/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Extract an agent session ID from a shared preview URL like /share/agent/{uuid}/preview */
export function extractSharedSessionIdFromUrl(pageUrl: string): string | null {
  try {
    const url = new URL(pageUrl);
    const match = url.pathname.match(/^\/share\/agent\/([0-9a-f-]{36})\/preview\/?$/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Latest completed run for a studio task URL, optionally before a cutoff. No access check. */
async function resolveLatestRunId(pool: PgPool, pageUrl: string, before?: Date): Promise<string | null> {
  let taskId = extractTaskIdFromUrl(pageUrl);

  // A showcase URL points at another gallery item; follow it to its task.
  if (!taskId) {
    const showcaseId = extractShowcaseIdFromUrl(pageUrl);
    if (showcaseId) {
      const gi = await pool.query<{ submitted_url: string; run_id: string | null }>(
        `SELECT submitted_url, run_id FROM gallery_items WHERE id = $1`,
        [showcaseId],
      );
      if (gi.rows[0]?.run_id) return gi.rows[0].run_id;
      if (gi.rows[0]?.submitted_url) {
        taskId = extractTaskIdFromUrl(gi.rows[0].submitted_url);
      }
    }
  }

  if (!taskId) return null;

  if (before) {
    const result = await pool.query<{ id: string }>(
      `SELECT id FROM runs WHERE task_id = $1 AND status = 'completed' AND created_at <= $2 ORDER BY created_at DESC LIMIT 1`,
      [taskId, before],
    );
    if (result.rows[0]) return result.rows[0].id;
  }

  const result = await pool.query<{ id: string }>(
    `SELECT id FROM runs WHERE task_id = $1 AND status = 'completed' ORDER BY created_at DESC LIMIT 1`,
    [taskId],
  );
  return result.rows[0]?.id ?? null;
}

async function viewerMaySeeRun(pool: PgPool, viewer: AuthContext | null, runId: string): Promise<boolean> {
  if (!viewer) return false;
  try {
    await requireArtifactRootViewer(pool, runId, viewer);
    return true;
  } catch {
    return false;
  }
}

/**
 * The run a URL resolves to, only when `viewer` may open its artifact. Used
 * where the caller is the user putting the item in the gallery: submit, the
 * owner's source-link edit, and admin add.
 */
export async function resolveViewableRunId(
  pool: PgPool,
  viewer: AuthContext | null,
  pageUrl: string,
  before?: Date,
): Promise<string | null> {
  if (!viewer) return null;
  const runId = await resolveLatestRunId(pool, pageUrl, before);
  if (!runId) return null;
  return (await viewerMaySeeRun(pool, viewer, runId)) ? runId : null;
}

/**
 * The item's submitter (else the admin who added it), built the way the auth
 * middleware builds a session's context. Null for a missing or disabled user.
 */
async function loadGalleryItemAuthority(pool: PgPool, itemId: string): Promise<AuthContext | null> {
  const result = await pool.query<{
    user_id: string;
    user_role: string;
    team_id: string | null;
    team_role: string | null;
  }>(
    `SELECT u.id AS user_id, u.role AS user_role, tm.team_id, tm.role AS team_role
       FROM gallery_items gi
       JOIN users u ON u.id = COALESCE(gi.submitted_by, gi.added_by) AND u.disabled = FALSE
       LEFT JOIN memberships tm ON tm.user_id = u.id AND tm.team_id = u.team_id
      WHERE gi.id = $1`,
    [itemId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    email: "",
    name: "",
    userRole: row.user_role,
    sessionToken: "",
    teamId: row.team_id,
    teamName: null,
    teamRole: row.team_role,
  };
}

/** True when the user who put the item in the gallery may view `runId`. */
export async function galleryItemMayUseRun(pool: PgPool, itemId: string, runId: string): Promise<boolean> {
  return viewerMaySeeRun(pool, await loadGalleryItemAuthority(pool, itemId), runId);
}

/**
 * The run a stored item may use: its pinned run, else the one its submitted
 * URL resolved to at `createdAt` — either way only if the item's authority may
 * view it. Used where there is no caller to authorise as: public list/get
 * backfill and clone.
 */
export async function resolveGalleryItemRun(
  pool: PgPool,
  item: { id: string; runId: string | null; submittedUrl: string | null; createdAt: Date },
): Promise<string | null> {
  const runId =
    item.runId ?? (item.submittedUrl ? await resolveLatestRunId(pool, item.submittedUrl, item.createdAt) : null);
  if (!runId) return null;
  return (await galleryItemMayUseRun(pool, item.id, runId)) ? runId : null;
}
