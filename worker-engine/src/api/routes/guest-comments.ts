/**
 * §34 Comment Mode v2 (PR-S1, sharing) — anonymous guest comments on a public
 * preview.
 *
 * An unauthenticated visitor on a public share link (`/share/agent/:sessionId/
 * preview`) can leave comments. Authorization is the file's public visibility
 * (reused from the cwd read gate): a comment can only be created/listed when the
 * target file is shared `public`. Guests must supply a name (stored as `author`)
 * and a client-generated `guest_id` (browser localStorage) so they can later see
 * ONLY their own comments. Guests cannot Send-to-chat, Solve-with-AI, resolve,
 * edit, delete, or see anyone else's comments — those stay on the auth-gated
 * routes. Per-IP rate limiting is handled by the global write limiter in
 * server.ts.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { ForbiddenError, isValidUUID, NotFoundError, normalizePageSlug, ValidationError } from "@/shared/index.ts";

type FileVisibility = "private" | "team" | "public";
type CommentViewport = "desktop" | "tablet" | "mobile";

interface CwdReadGate {
  assertReadableFile(
    sessionId: string,
    relPath: string,
    ctx: AuthContext,
  ): Promise<{ safePath: string; visibility: FileVisibility }>;
}

interface GuestCommentRow {
  id: string;
  task_id: string;
  session_id: string | null;
  text: string;
  status: string;
  node_id: string | null;
  x: number | null;
  y: number | null;
  viewport: CommentViewport;
  artifact_version: number | null;
  author: string | null;
  author_id: string | null;
  guest_id: string | null;
  parent_comment_id: string | null;
  target_path: string | null;
  page_slug: string | null;
  created_at: Date;
  updated_at: Date;
}

interface GuestCreateBody {
  file: string;
  text: string;
  name: string;
  guestId: string;
  artifactVersion: number | null;
  nodeId: string | null;
  x: number | null;
  y: number | null;
  viewport: CommentViewport;
  parentCommentId: string | null;
}

const GUEST_COMMENTS_RE = /^\/agent\/sessions\/([^/]+)\/guest-comments$/i;
const GUEST_COMMENT_RE = /^\/agent\/sessions\/([^/]+)\/guest-comments\/([^/]+)$/i;
const VALID_VIEWPORTS: ReadonlySet<string> = new Set(["desktop", "tablet", "mobile"]);
const MAX_GUEST_NAME_CHARS = 80;
const MAX_GUEST_TEXT_CHARS = 10_000;
const MAX_GUEST_ID_CHARS = 128;
/** Element selectors are four short segments plus an 80-character text snippet. */
const MAX_GUEST_NODE_ID_CHARS = 2_000;
/**
 * Anonymous request bodies are read with a hard byte cap. 48 KiB fits the
 * longest allowed comment (10,000 characters at three UTF-8 bytes each) plus
 * every other capped field, and nothing larger is ever parsed.
 */
const GUEST_COMMENT_BODY_MAX_BYTES = 48 * 1024;

const RETURNING = `id, task_id, session_id, text, status, node_id, x, y, viewport,
  artifact_version, author, author_id, author_detached_reason, guest_id, parent_comment_id, target_path, page_slug,
  created_at, updated_at`;

export function createGuestCommentsHandler(pool: PgPool, cwd: CwdReadGate, projectEvents?: ProjectEventBus) {
  // Mirror the owner route: ping the task's project SSE channel so the owner's
  // awareness (unread dot, feedback cards, pins) updates live when a guest
  // leaves/edits/deletes a comment. Task id only — clients refetch.
  async function notifyCommentChange(taskId: string): Promise<void> {
    if (!projectEvents) return;
    const r = await pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [taskId]);
    const projectId = r.rows[0]?.project_id;
    if (projectId) await projectEvents.publish(projectId, { type: "comment", payload: { task_id: taskId } });
  }

  async function resolveTaskId(sessionId: string): Promise<string> {
    const result = await pool.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [
      sessionId,
    ]);
    const taskId = result.rows[0]?.task_id;
    if (!taskId) throw new NotFoundError("Session", sessionId);
    return taskId;
  }

  /** Authorize by the file being shared publicly; returns the sanitized path. */
  async function requirePublicFile(sessionId: string, file: string, ctx: AuthContext): Promise<string> {
    const { safePath, visibility } = await cwd.assertReadableFile(sessionId, file, ctx);
    if (visibility !== "public") throw new ForbiddenError("This preview is not shared publicly");
    return safePath;
  }

  /**
   * The generation a guest is commenting on. The public link serves the
   * session's CURRENT file, i.e. the latest version, so a guest comment must be
   * stamped with it (not v1) — otherwise the owner, viewing the latest version,
   * wouldn't see it (their overlay is version-scoped). Version number mirrors
   * the FE `latestVersionNumber`: the count of user-message turns (min 1).
   */
  async function latestVersionNumber(sessionId: string): Promise<number> {
    const result = await pool.query<{ n: string }>(
      `SELECT count(*)::int AS n FROM agent_messages
        WHERE session_id = $1 AND role = 'user' AND message_type = 'message'`,
      [sessionId],
    );
    return Math.max(1, Number(result.rows[0]?.n ?? 0));
  }

  async function create(req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
    const body = validateCreateBody(await readJsonBody<unknown>(req, { maxBytes: GUEST_COMMENT_BODY_MAX_BYTES }));
    const safePath = await requirePublicFile(sessionId, body.file, ctx);
    const taskId = await resolveTaskId(sessionId);

    if (body.parentCommentId) {
      await requireOwnRootComment(taskId, body.parentCommentId, body.guestId);
    }

    const artifactVersion = body.artifactVersion ?? (await latestVersionNumber(sessionId));
    const pageSlug = normalizePageSlug(safePath.replace(/\.html$/i, ""));
    const result = await pool.query<GuestCommentRow>(
      `INSERT INTO agent_task_comments (
         task_id, session_id, artifact_version, node_id, x, y, text, author,
         author_id, guest_id, parent_comment_id, viewport, target_path, page_slug, scope
       )
       VALUES ($1, $2, COALESCE($3, 1), $4, $5, $6, $7, $8, NULL, $9, $10, $11, $12, $13, 'page')
       RETURNING ${RETURNING}`,
      [
        taskId,
        sessionId,
        artifactVersion,
        body.nodeId,
        body.x,
        body.y,
        body.text,
        body.name,
        body.guestId,
        body.parentCommentId,
        body.viewport,
        safePath,
        pageSlug,
      ],
    );
    await notifyCommentChange(taskId);
    return jsonResponse(result.rows[0], 201);
  }

  async function list(req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const file = url.searchParams.get("file")?.trim();
    const guestId = url.searchParams.get("guest_id")?.trim();
    if (!file) throw new ValidationError("file is required", { file: "must be provided" });
    if (!guestId) throw new ValidationError("guest_id is required", { guest_id: "must be provided" });

    const safePath = await requirePublicFile(sessionId, file, ctx);
    const taskId = await resolveTaskId(sessionId);

    const result = await pool.query<GuestCommentRow>(
      `SELECT ${RETURNING}
         FROM agent_task_comments
        WHERE task_id = $1
          AND guest_id = $2
          AND target_path = $3
          AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC`,
      [taskId, guestId, safePath],
    );
    return jsonResponse(result.rows);
  }

  /** Verify a comment belongs to this public session AND to the calling guest,
      and the file is still shared publicly. Throws 404/403 otherwise. */
  async function requireOwnGuestComment(
    sessionId: string,
    commentId: string,
    guestId: string,
    ctx: AuthContext,
  ): Promise<void> {
    const taskId = await resolveTaskId(sessionId);
    const result = await pool.query<{ task_id: string; guest_id: string | null; target_path: string | null }>(
      `SELECT task_id, guest_id, target_path FROM agent_task_comments WHERE id = $1 AND deleted_at IS NULL`,
      [commentId],
    );
    const row = result.rows[0];
    if (!row || row.task_id !== taskId) throw new NotFoundError("Comment", commentId);
    if (!row.guest_id || row.guest_id !== guestId) throw new ForbiddenError("You can only change your own comments");
    await requirePublicFile(sessionId, row.target_path ?? "index.html", ctx);
  }

  async function update(req: Request, sessionId: string, commentId: string, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req, { maxBytes: GUEST_COMMENT_BODY_MAX_BYTES });
    const guestId = readGuestId(body.guest_id ?? body.guestId);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new ValidationError("text is required", { text: "must be a non-empty string" });
    if (text.length > MAX_GUEST_TEXT_CHARS) {
      throw new ValidationError(`text is too long (max ${MAX_GUEST_TEXT_CHARS} chars)`, { text: "too long" });
    }
    await requireOwnGuestComment(sessionId, commentId, guestId, ctx);
    const result = await pool.query<GuestCommentRow>(
      `UPDATE agent_task_comments SET text = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING ${RETURNING}`,
      [commentId, text],
    );
    if (!result.rows[0]) throw new NotFoundError("Comment", commentId);
    await notifyCommentChange(result.rows[0].task_id);
    return jsonResponse(result.rows[0]);
  }

  async function remove(req: Request, sessionId: string, commentId: string, ctx: AuthContext): Promise<Response> {
    const guestId = readGuestId(new URL(req.url).searchParams.get("guest_id"));
    await requireOwnGuestComment(sessionId, commentId, guestId, ctx);
    // Soft-delete (matches the owner route); list filters deleted_at IS NULL.
    const result = await pool.query<{ task_id: string }>(
      `UPDATE agent_task_comments SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING task_id`,
      [commentId],
    );
    if (result.rows[0]) await notifyCommentChange(result.rows[0].task_id);
    return jsonResponse({ deleted: true });
  }

  /** A guest may only reply to a root comment they themselves created. */
  async function requireOwnRootComment(taskId: string, parentId: string, guestId: string): Promise<void> {
    const result = await pool.query<{ task_id: string; guest_id: string | null; parent_comment_id: string | null }>(
      `SELECT task_id, guest_id, parent_comment_id
         FROM agent_task_comments
        WHERE id = $1 AND deleted_at IS NULL`,
      [parentId],
    );
    const row = result.rows[0];
    if (!row || row.task_id !== taskId || row.guest_id !== guestId) {
      throw new ForbiddenError("You can only reply to your own comments");
    }
    if (row.parent_comment_id !== null) {
      throw new ValidationError("Replies cannot be nested under another reply", { parent_comment_id: "not a root" });
    }
  }

  return {
    async handle(req: Request, ctx: AuthContext): Promise<Response> {
      const path = new URL(req.url).pathname;
      const oneMatch = GUEST_COMMENT_RE.exec(path);
      if (oneMatch) {
        const sessionId = oneMatch[1] ?? "";
        const commentId = oneMatch[2] ?? "";
        if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
        if (!isValidUUID(commentId)) throw new ValidationError("comment_id must be a valid UUID");
        if (req.method === "PATCH") return update(req, sessionId, commentId, ctx);
        if (req.method === "DELETE") return remove(req, sessionId, commentId, ctx);
      }
      const match = GUEST_COMMENTS_RE.exec(path);
      if (match) {
        const sessionId = match[1] ?? "";
        if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
        if (req.method === "GET") return list(req, sessionId, ctx);
        if (req.method === "POST") return create(req, sessionId, ctx);
      }
      throw new NotFoundError("Route", path);
    },
  };
}

function validateCreateBody(raw: unknown): GuestCreateBody {
  if (!raw || typeof raw !== "object") throw new ValidationError("Request body must be a JSON object");
  const obj = raw as Record<string, unknown>;

  const file = readString(obj, "file", "target_path", "targetPath")?.trim();
  if (!file) throw new ValidationError("file is required", { file: "must be a non-empty string" });

  const text = readString(obj, "text")?.trim();
  if (!text) throw new ValidationError("text is required", { text: "must be a non-empty string" });
  if (text.length > MAX_GUEST_TEXT_CHARS) {
    throw new ValidationError(`text is too long (max ${MAX_GUEST_TEXT_CHARS} chars)`, { text: "too long" });
  }

  const name = readString(obj, "name", "author")?.trim();
  if (!name) throw new ValidationError("name is required", { name: "must be a non-empty string" });
  if (name.length > MAX_GUEST_NAME_CHARS) {
    throw new ValidationError(`name is too long (max ${MAX_GUEST_NAME_CHARS} chars)`, { name: "too long" });
  }

  const guestId = readString(obj, "guest_id", "guestId")?.trim();
  if (!guestId) throw new ValidationError("guest_id is required", { guest_id: "must be a non-empty string" });
  if (guestId.length > MAX_GUEST_ID_CHARS) {
    throw new ValidationError(`guest_id is too long (max ${MAX_GUEST_ID_CHARS} chars)`, { guest_id: "too long" });
  }

  const rawViewport = readString(obj, "viewport");
  const viewport = (rawViewport && VALID_VIEWPORTS.has(rawViewport) ? rawViewport : "desktop") as CommentViewport;

  const nodeId = readString(obj, "node_id", "nodeId");
  if (nodeId && nodeId.length > MAX_GUEST_NODE_ID_CHARS) {
    throw new ValidationError(`node_id is too long (max ${MAX_GUEST_NODE_ID_CHARS} chars)`, { node_id: "too long" });
  }

  const parentCommentId = readString(obj, "parent_comment_id", "parentCommentId")?.trim() || null;
  if (parentCommentId && !isValidUUID(parentCommentId)) {
    throw new ValidationError("parent_comment_id must be a valid UUID", { parent_comment_id: "invalid" });
  }

  return {
    file,
    text,
    name,
    guestId,
    artifactVersion: readNumber(obj, "artifact_version", "artifactVersion"),
    nodeId,
    x: readNumber(obj, "x"),
    y: readNumber(obj, "y"),
    viewport,
    parentCommentId,
  };
}

function readGuestId(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) throw new ValidationError("guest_id is required", { guest_id: "must be a non-empty string" });
  if (value.length > MAX_GUEST_ID_CHARS) {
    throw new ValidationError(`guest_id is too long (max ${MAX_GUEST_ID_CHARS} chars)`, { guest_id: "too long" });
  }
  return value;
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return null;
}

function readNumber(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}
