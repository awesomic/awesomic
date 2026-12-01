import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, isValidUUID, NotFoundError, normalizePageSlug, ValidationError } from "@/shared/index.ts";

type CommentViewport = "desktop" | "tablet" | "mobile";

interface CwdReadGate {
  assertReadableFile(sessionId: string, relPath: string, ctx: AuthContext): Promise<{ safePath: string }>;
}

interface SessionCommentRow {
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
  author_detached_reason: "account_deleted" | null;
  parent_comment_id: string | null;
  target_path: string | null;
  page_slug: string | null;
  created_at: Date;
  updated_at: Date;
}

interface CreateBody {
  file: string;
  text: string;
  artifactVersion: number | null;
  nodeId: string | null;
  x: number | null;
  y: number | null;
  viewport: CommentViewport;
  parentCommentId: string | null;
}

const SESSION_COMMENTS_RE = /^\/agent\/sessions\/([^/]+)\/comments$/i;
const VALID_VIEWPORTS: ReadonlySet<string> = new Set(["desktop", "tablet", "mobile"]);
const MAX_TEXT_CHARS = 10_000;

const RETURNING = `id, task_id, session_id, text, status, node_id, x, y, viewport,
  artifact_version, author, author_id, author_detached_reason, parent_comment_id, target_path, page_slug,
  created_at, updated_at`;

export function createSessionCommentsHandler(pool: PgPool, cwd: CwdReadGate, projectEvents?: ProjectEventBus) {
  async function notifyCommentChange(taskId: string): Promise<void> {
    if (!projectEvents) return;
    const r = await pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [taskId]);
    const projectId = r.rows[0]?.project_id;
    if (projectId) await projectEvents.publish(projectId, { type: "comment", payload: { task_id: taskId } });
  }

  /**
   * The session's task and whether the caller has project access to it. A file
   * shared `public` passes the read gate for any signed-in user, so reading it
   * says nothing about membership: an outsider is treated like a guest and only
   * ever sees or extends their own comments.
   */
  async function resolveCommenter(sessionId: string, ctx: AuthContext): Promise<{ taskId: string; isMember: boolean }> {
    const result = await pool.query<{
      task_id: string;
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
    }>(
      `SELECT s.task_id, t.created_by, t.team_id, t.project_id
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
        WHERE s.id = $1`,
      [sessionId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("Session", sessionId);
    const isMember = await authorizeTaskAccess(
      pool,
      { id: row.task_id, createdBy: row.created_by, teamId: row.team_id, projectId: row.project_id },
      ctx,
      "view",
    );
    return { taskId: row.task_id, isMember };
  }

  async function latestVersionNumber(sessionId: string): Promise<number> {
    const result = await pool.query<{ n: string }>(
      `SELECT count(*)::int AS n FROM agent_messages
        WHERE session_id = $1 AND role = 'user' AND message_type = 'message'`,
      [sessionId],
    );
    return Math.max(1, Number(result.rows[0]?.n ?? 0));
  }

  async function list(req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const file = url.searchParams.get("file")?.trim();
    if (!file) throw new ValidationError("file is required", { file: "must be provided" });
    const { safePath } = await cwd.assertReadableFile(sessionId, file, ctx);
    const { taskId, isMember } = await resolveCommenter(sessionId, ctx);
    const result = await pool.query<SessionCommentRow>(
      `SELECT ${RETURNING}
         FROM agent_task_comments
        WHERE task_id = $1
          AND target_path = $2
          AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR author_id = $3::uuid)
        ORDER BY created_at ASC, id ASC`,
      [taskId, safePath, isMember ? null : ctx.userId],
    );
    return jsonResponse(result.rows);
  }

  async function create(req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
    const body = validateCreateBody(await readJsonBody<unknown>(req));
    const { safePath } = await cwd.assertReadableFile(sessionId, body.file, ctx);
    const { taskId, isMember } = await resolveCommenter(sessionId, ctx);

    if (body.parentCommentId) {
      await requireRootCommentOnTask(taskId, body.parentCommentId, isMember ? null : ctx.userId);
    }

    const artifactVersion = body.artifactVersion ?? (await latestVersionNumber(sessionId));
    const pageSlug = normalizePageSlug(safePath.replace(/\.html$/i, ""));
    const result = await pool.query<SessionCommentRow>(
      `INSERT INTO agent_task_comments (
         task_id, session_id, artifact_version, node_id, x, y, text, author,
         author_id, guest_id, parent_comment_id, viewport, target_path, page_slug, scope
       )
       VALUES ($1, $2, COALESCE($3, 1), $4, $5, $6, $7, $8, $9, NULL, $10, $11, $12, $13, 'page')
       RETURNING ${RETURNING}`,
      [
        taskId,
        sessionId,
        artifactVersion,
        body.nodeId,
        body.x,
        body.y,
        body.text,
        // Never the email: a signed-in outsider's comment can reach other viewers.
        ctx.name || null,
        ctx.userId,
        body.parentCommentId,
        body.viewport,
        safePath,
        pageSlug,
      ],
    );
    await notifyCommentChange(taskId);
    return jsonResponse(result.rows[0], 201);
  }

  /** `ownerOnlyUserId` set: an outsider may only reply under their own root comment. */
  async function requireRootCommentOnTask(
    taskId: string,
    parentId: string,
    ownerOnlyUserId: string | null,
  ): Promise<void> {
    const result = await pool.query<{ task_id: string; parent_comment_id: string | null; author_id: string | null }>(
      `SELECT task_id, parent_comment_id, author_id FROM agent_task_comments WHERE id = $1 AND deleted_at IS NULL`,
      [parentId],
    );
    const row = result.rows[0];
    if (!row || row.task_id !== taskId) throw new NotFoundError("Comment", parentId);
    if (ownerOnlyUserId !== null && row.author_id !== ownerOnlyUserId) {
      throw new ForbiddenError("You can only reply to your own comments");
    }
    if (row.parent_comment_id !== null) {
      throw new ValidationError("Replies cannot be nested under another reply", { parent_comment_id: "not a root" });
    }
  }

  return {
    async handle(req: Request, ctx: AuthContext): Promise<Response> {
      const path = new URL(req.url).pathname;
      const match = SESSION_COMMENTS_RE.exec(path);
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

function validateCreateBody(raw: unknown): CreateBody {
  if (!raw || typeof raw !== "object") throw new ValidationError("Request body must be a JSON object");
  const obj = raw as Record<string, unknown>;

  const file = readString(obj, "file", "target_path", "targetPath")?.trim();
  if (!file) throw new ValidationError("file is required", { file: "must be a non-empty string" });

  const text = readString(obj, "text")?.trim();
  if (!text) throw new ValidationError("text is required", { text: "must be a non-empty string" });
  if (text.length > MAX_TEXT_CHARS) {
    throw new ValidationError(`text is too long (max ${MAX_TEXT_CHARS} chars)`, { text: "too long" });
  }

  const rawViewport = readString(obj, "viewport");
  const viewport = (rawViewport && VALID_VIEWPORTS.has(rawViewport) ? rawViewport : "desktop") as CommentViewport;

  const parentCommentId = readString(obj, "parent_comment_id", "parentCommentId")?.trim() || null;
  if (parentCommentId && !isValidUUID(parentCommentId)) {
    throw new ValidationError("parent_comment_id must be a valid UUID", { parent_comment_id: "invalid" });
  }

  return {
    file,
    text,
    artifactVersion: readNumber(obj, "artifact_version", "artifactVersion"),
    nodeId: readString(obj, "node_id", "nodeId"),
    x: readNumber(obj, "x"),
    y: readNumber(obj, "y"),
    viewport,
    parentCommentId,
  };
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
