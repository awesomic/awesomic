/**
 * Content reports (Apple App Review guideline 1.2): a signed-in viewer reports
 * another user's public work or an AI reply in a chat they can view, and
 * Awesomic admins review the queue.
 *
 * The reported owner is resolved here from the target row, never from the
 * request. Public work must be public right now; an AI reply must sit in a
 * task the reporter may view. One open report per reporter and target: a
 * repeat returns the existing report.
 */

import { publicGalleryMediaEligibilityExists } from "@/api/lib/gallery-public-eligibility.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import type { PgPool } from "@/db/pool.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";

/** Another user's public work: what a viewer can both report and block the creator of. */
export const PUBLIC_CONTENT_TARGET_TYPES = ["gallery_item", "user_profile", "agent_preview", "skill"] as const;
export const CONTENT_REPORT_TARGET_TYPES = [...PUBLIC_CONTENT_TARGET_TYPES, "agent_message"] as const;
export const CONTENT_REPORT_REASONS = ["spam", "sexual", "violence", "hate", "copyright", "other"] as const;
export const CONTENT_REPORT_STATUSES = ["open", "actioned", "dismissed"] as const;
export const CONTENT_REPORT_NOTE_MAX_CHARS = 500;
const TARGET_PATH_MAX_CHARS = 1024;
const ADMIN_LIST_LIMIT = 200;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INPUT_FIELDS = new Set(["target_type", "target_id", "target_path", "reason", "note"]);

export type ContentReportTargetType = (typeof CONTENT_REPORT_TARGET_TYPES)[number];
export type PublicContentTargetType = (typeof PUBLIC_CONTENT_TARGET_TYPES)[number];
export type ContentReportReason = (typeof CONTENT_REPORT_REASONS)[number];
export type ContentReportStatus = (typeof CONTENT_REPORT_STATUSES)[number];

export interface ContentReportInput {
  targetType: ContentReportTargetType;
  targetId: string;
  targetPath: string | null;
  reason: ContentReportReason;
  note: string | null;
}

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function parseContentReportInput(raw: Record<string, unknown>): ContentReportInput {
  const unknown = Object.keys(raw).find((key) => !INPUT_FIELDS.has(key));
  if (unknown) throw new ValidationError(`Unknown field: ${unknown}`, { [unknown]: "unknown field" });
  if (!isOneOf(CONTENT_REPORT_TARGET_TYPES, raw.target_type)) {
    throw new ValidationError("target_type is not reportable", { target_type: "invalid" });
  }
  if (typeof raw.target_id !== "string" || !UUID_PATTERN.test(raw.target_id)) {
    throw new ValidationError("target_id must be a UUID", { target_id: "invalid" });
  }
  if (!isOneOf(CONTENT_REPORT_REASONS, raw.reason)) {
    throw new ValidationError("reason is not supported", { reason: "invalid" });
  }
  const note = raw.note === undefined || raw.note === null ? "" : raw.note;
  if (typeof note !== "string" || note.trim().length > CONTENT_REPORT_NOTE_MAX_CHARS) {
    throw new ValidationError(`note must be at most ${CONTENT_REPORT_NOTE_MAX_CHARS} characters`, { note: "invalid" });
  }
  const path = raw.target_path === undefined || raw.target_path === null ? "" : raw.target_path;
  // Only a shared preview has a file inside the target; it lets the team open what was reported.
  if (
    typeof path !== "string" ||
    path.length > TARGET_PATH_MAX_CHARS ||
    (path && raw.target_type !== "agent_preview")
  ) {
    throw new ValidationError("target_path is only accepted for a shared preview", { target_path: "invalid" });
  }
  return {
    targetType: raw.target_type,
    targetId: raw.target_id.toLowerCase(),
    targetPath: path.trim() || null,
    reason: raw.reason,
    note: note.trim() || null,
  };
}

/** The public-visibility rule and owner column for another user's public work. */
export const PUBLIC_CONTENT_OWNER_SQL: Record<PublicContentTargetType, string> = {
  // The same visibility rule as the public Trends item route.
  gallery_item: `SELECT gi.submitted_by AS owner_id FROM gallery_items gi
                  WHERE gi.id = $1 AND gi.is_published = TRUE AND gi.status = 'approved'
                    AND ${publicGalleryMediaEligibilityExists("gi")}`,
  user_profile: `SELECT id AS owner_id FROM users
                  WHERE id = $1 AND profile_public = TRUE AND disabled = FALSE`,
  agent_preview: `SELECT COALESCE(fs.created_by, t.created_by) AS owner_id
                    FROM agent_session_file_shares fs
                    JOIN agent_sessions s ON s.id = fs.session_id
                    JOIN tasks t ON t.id = s.task_id
                   WHERE fs.session_id = $1 AND fs.visibility = 'public'
                   ORDER BY fs.updated_at DESC
                   LIMIT 1`,
  skill: `SELECT created_by AS owner_id FROM skills
           WHERE id = $1 AND status = 'active' AND visibility IN ('public', 'community')`,
};

/**
 * An AI reply (an assistant chat message) and the task that holds it. The task
 * creator is recorded as the owner so the team sees whose chat it came from.
 */
const AGENT_MESSAGE_SQL = `SELECT m.session_id, t.created_by AS owner_id
                             FROM agent_messages m
                             JOIN agent_sessions s ON s.id = m.session_id
                             JOIN tasks t ON t.id = s.task_id
                            WHERE m.id = $1 AND m.role = 'assistant' AND m.message_type = 'message'`;

interface ReportRow {
  id: string;
  status: ContentReportStatus;
}

export function createContentReportHandlers(pool: PgPool) {
  async function create(req: Request, ctx: AuthContext): Promise<Response> {
    const input = parseContentReportInput(await readJsonBody(req, { maxBytes: 8 * 1024 }));
    const owner = await resolveTargetOwner(input, ctx);

    const inserted = await pool.query<ReportRow>(
      `INSERT INTO content_reports (reporter_id, target_type, target_id, target_path, target_owner_id, reason, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open' DO NOTHING
       RETURNING id, status`,
      [ctx.userId, input.targetType, input.targetId, input.targetPath, owner, input.reason, input.note],
    );
    if (inserted.rows[0]) return jsonResponse(inserted.rows[0], 201);

    const existing = await pool.query<ReportRow>(
      `SELECT id, status FROM content_reports
        WHERE reporter_id = $1 AND target_type = $2 AND target_id = $3 AND status = 'open'`,
      [ctx.userId, input.targetType, input.targetId],
    );
    if (!existing.rows[0]) throw new ConflictError("The report changed while saving. Try again.");
    return jsonResponse(existing.rows[0], 200);
  }

  /** The owner to record, after the reporter is proven allowed to report this target. */
  async function resolveTargetOwner(input: ContentReportInput, ctx: AuthContext): Promise<string | null> {
    if (input.targetType === "agent_message") {
      const row = (
        await pool.query<{ session_id: string; owner_id: string | null }>(AGENT_MESSAGE_SQL, [input.targetId])
      ).rows[0];
      if (!row) throw new NotFoundError("chat message", input.targetId);
      // The chat's own view gate; a reply the reporter cannot view is the same 404 as a missing one.
      await requireAgentSessionViewer(pool, row.session_id, ctx).catch((error: unknown) => {
        throw error instanceof ForbiddenError ? new NotFoundError("chat message", input.targetId) : error;
      });
      // The reporter's own chat is the usual case: the AI wrote the reply, not them.
      return row.owner_id;
    }
    const target = await pool.query<{ owner_id: string | null }>(PUBLIC_CONTENT_OWNER_SQL[input.targetType], [
      input.targetId,
    ]);
    const owner = target.rows[0];
    if (!owner) throw new NotFoundError("public content", input.targetId);
    if (owner.owner_id === ctx.userId) {
      throw new ValidationError("You can't report your own content", { target_id: "own content" });
    }
    return owner.owner_id;
  }

  async function adminList(req: Request, ctx: AuthContext): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    const status = new URL(req.url).searchParams.get("status") ?? "open";
    if (!isOneOf(CONTENT_REPORT_STATUSES, status)) {
      throw new ValidationError("status is not supported", { status: "invalid" });
    }
    const result = await pool.query(
      `SELECT cr.id, cr.target_type, cr.target_id, cr.target_path, cr.reason, cr.note, cr.status,
              cr.created_at, cr.reviewed_at,
              cr.reporter_id, reporter.email AS reporter_email,
              cr.target_owner_id, owner.email AS target_owner_email,
              reported_message_session.task_id AS target_task_id
         FROM content_reports cr
         LEFT JOIN users reporter ON reporter.id = cr.reporter_id
         LEFT JOIN users owner ON owner.id = cr.target_owner_id
         LEFT JOIN agent_messages reported_message
           ON cr.target_type = 'agent_message' AND reported_message.id = cr.target_id
         LEFT JOIN agent_sessions reported_message_session ON reported_message_session.id = reported_message.session_id
        WHERE cr.status = $1
        ORDER BY cr.created_at DESC
        LIMIT $2`,
      [status, ADMIN_LIST_LIMIT],
    );
    return jsonResponse({ reports: result.rows });
  }

  async function adminReview(req: Request, ctx: AuthContext, id: string): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    const body = await readJsonBody(req, { maxBytes: 1024 });
    // Reopening is not offered: a reopened row could collide with the reporter's newer open report.
    if (body.status !== "actioned" && body.status !== "dismissed") {
      throw new ValidationError("status must be actioned or dismissed", { status: "invalid" });
    }
    const result = await pool.query<ReportRow>(
      `UPDATE content_reports SET status = $2, reviewed_by = $3, reviewed_at = NOW()
        WHERE id = $1
        RETURNING id, status`,
      [id, body.status, ctx.userId],
    );
    if (!result.rows[0]) throw new NotFoundError("content report", id);
    return jsonResponse(result.rows[0]);
  }

  return { create, adminList, adminReview };
}

const IMPERSONATION_REFUSAL = "An impersonated session cannot review content reports";

export function createContentReportRouteEntries(deps: {
  pool: PgPool;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}): RouteEntry<AuthContext>[] {
  const handlers = createContentReportHandlers(deps.pool);
  const auth = (handler: AuthHandler) => withErrorHandler(deps.withAuth(handler));
  return [
    {
      id: "content-reports.create",
      method: "POST",
      path: "/content-reports",
      access: "auth",
      handler: auth(handlers.create),
    },
    {
      id: "admin.content-reports.list",
      method: "GET",
      path: "/admin/content-reports",
      access: "auth",
      handler: auth(handlers.adminList),
    },
    {
      id: "admin.content-reports.review",
      method: "PATCH",
      path: "/admin/content-reports/:id(uuid)",
      access: "auth",
      handler: (req, routeCtx) =>
        auth((authedReq, ctx) => handlers.adminReview(authedReq, ctx, routeCtx.params.id ?? ""))(req),
    },
  ];
}
