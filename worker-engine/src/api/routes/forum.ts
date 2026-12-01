/**
 * Generic authenticated forum routes.
 *
 * Product-agnostic forum surface: posts, comments, attachments, and per-user
 * post/comment upvotes.
 */

import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildForumAttachmentKey, buildForumCommentAttachmentKey } from "@/storage/keys.ts";
import { sandboxedResponseHeaders } from "./sandbox-csp.ts";

const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const VALID_KINDS = new Set(["issue", "request", "showcase", "question"]);
const VALID_SORTS = new Set(["new", "popular"]);
const VALID_STATUSES = new Set(["open", "planned", "done"]);
const MAX_ATTACHMENTS_PER_POST = 5;
const MAX_ATTACHMENT_BYTES = 10_000_000;
const ALLOWED_ATTACHMENT_TYPES = new Set([
  "application/json",
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/markdown",
  "text/plain",
]);

type ForumPostKind = "issue" | "request" | "showcase" | "question";
type ForumSort = "new" | "popular";

interface ForumPostRow {
  id: string;
  title: string;
  body: string;
  kind: ForumPostKind;
  status: "open" | "planned" | "done";
  created_by: string | null;
  author_name: string | null;
  author_avatar_url: string | null;
  created_at: string;
  updated_at: string;
  upvote_count: number;
  comment_count: number;
  upvoted_by_me: boolean | null;
  latest_comment_at: string | null;
}

interface ForumCommentRow {
  id: string;
  post_id: string;
  body: string;
  created_by: string | null;
  author_name: string | null;
  author_avatar_url: string | null;
  created_at: string;
  upvote_count: number;
  upvoted_by_me: boolean | null;
}

interface ForumAttachmentRow {
  id: string;
  post_id: string | null;
  comment_id: string | null;
  uploaded_by: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  created_at: string;
}

interface ForumCommentResponse extends ForumCommentRow {
  upvote_count: number;
  upvoted_by_me: boolean;
  attachments: ForumAttachmentResponse[];
}

interface ForumPostResponse extends ForumPostRow {
  comments: ForumCommentResponse[];
  attachments: ForumAttachmentResponse[];
}

interface ForumAttachmentResponse extends Omit<ForumAttachmentRow, "storage_key"> {
  url: string;
}

function requireUuid(raw: string, field: string): string {
  if (!UUID_REGEX.test(raw)) throw new ValidationError(`${field} must be a UUID`, { [field]: "must be a UUID" });
  return raw;
}

function requiredText(body: Record<string, unknown>, key: string, maxLength: number): string {
  const raw = body[key];
  if (typeof raw !== "string") throw new ValidationError(`${key} must be a string`, { [key]: "required" });
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError(`${key} is required`, { [key]: "required" });
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${key} must be <= ${maxLength} characters`, { [key]: `max ${maxLength}` });
  }
  return trimmed;
}

function optionalKind(raw: unknown): ForumPostKind {
  if (raw === undefined || raw === null || raw === "") return "request";
  if (typeof raw === "string" && VALID_KINDS.has(raw)) return raw as ForumPostKind;
  throw new ValidationError("kind must be issue, request, showcase, or question", { kind: "invalid" });
}

function sortFromRequest(req: Request): ForumSort {
  const raw = new URL(req.url).searchParams.get("sort") ?? "new";
  if (VALID_SORTS.has(raw)) return raw as ForumSort;
  throw new ValidationError("sort must be new or popular", { sort: "invalid" });
}

function mapAttachment(row: ForumAttachmentRow): ForumAttachmentResponse {
  const { storage_key: _storageKey, ...rest } = row;
  return {
    ...rest,
    size_bytes: Number(row.size_bytes ?? 0),
    url: `/api/forum/attachments/${row.id}/download`,
  };
}

function mapComment(row: ForumCommentRow, attachments: ForumAttachmentRow[] = []): ForumCommentResponse {
  return {
    ...row,
    upvote_count: Number(row.upvote_count ?? 0),
    upvoted_by_me: row.upvoted_by_me === true,
    attachments: attachments.map(mapAttachment),
  };
}

function mapPost(
  row: ForumPostRow,
  comments: ForumCommentRow[],
  attachments: ForumAttachmentRow[] = [],
  commentAttachments: Map<string, ForumAttachmentRow[]> = new Map(),
): ForumPostResponse {
  return {
    ...row,
    upvote_count: Number(row.upvote_count ?? 0),
    comment_count: Number(row.comment_count ?? 0),
    upvoted_by_me: row.upvoted_by_me === true,
    comments: comments.map((comment) => mapComment(comment, commentAttachments.get(comment.id) ?? [])),
    attachments: attachments.map(mapAttachment),
  };
}

function sanitizeFileName(raw: string | null): string {
  const name = (raw ?? "").replace(/[/\\\0\r\n]/g, "_").trim();
  return name.slice(0, 240) || "attachment";
}

function attachmentContentType(req: Request): string {
  return req.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function createForumHandlers(pool: PgPool) {
  async function loadPosts(ctx: AuthContext, opts: { postId?: string; sort?: ForumSort } = {}) {
    const sort = opts.sort ?? "new";
    const orderBy =
      sort === "popular" ? "upvote_count DESC, comment_count DESC, p.created_at DESC" : "p.created_at DESC";
    const postFilter = opts.postId ? "WHERE p.id = $2::uuid" : "";
    const params = opts.postId ? [ctx.userId, opts.postId] : [ctx.userId];

    const postsResult = await pool.query<ForumPostRow>(
      `SELECT p.id,
              p.title,
              p.body,
              p.kind,
              p.status,
              p.created_by,
              u.name AS author_name,
              u.avatar_url AS author_avatar_url,
              p.created_at,
              p.updated_at,
              COUNT(DISTINCT v.user_id)::int AS upvote_count,
              COUNT(DISTINCT c.id)::int AS comment_count,
              COALESCE(BOOL_OR(v.user_id = $1::uuid), FALSE) AS upvoted_by_me,
              MAX(c.created_at) AS latest_comment_at
         FROM forum_posts p
         LEFT JOIN users u ON u.id = p.created_by
         LEFT JOIN forum_post_votes v ON v.post_id = p.id
         LEFT JOIN forum_comments c ON c.post_id = p.id
         ${postFilter}
        GROUP BY p.id, u.name, u.avatar_url
        ORDER BY (p.status = 'done') ASC, ${orderBy}
        LIMIT 100`,
      params,
    );

    const postIds = postsResult.rows.map((post) => post.id);
    if (postIds.length === 0) return [];

    const commentsResult = await pool.query<ForumCommentRow>(
      `SELECT c.id,
              c.post_id,
              c.body,
              c.created_by,
              u.name AS author_name,
              u.avatar_url AS author_avatar_url,
              c.created_at,
              COUNT(DISTINCT cv.user_id)::int AS upvote_count,
              COALESCE(BOOL_OR(cv.user_id = $2::uuid), FALSE) AS upvoted_by_me
         FROM forum_comments c
         LEFT JOIN users u ON u.id = c.created_by
         LEFT JOIN forum_comment_votes cv ON cv.comment_id = c.id
        WHERE c.post_id = ANY($1::uuid[])
        GROUP BY c.id, u.name, u.avatar_url
        ORDER BY c.created_at ASC`,
      [postIds, ctx.userId],
    );

    const commentsByPost = new Map<string, ForumCommentRow[]>();
    const commentIds: string[] = [];
    for (const comment of commentsResult.rows) {
      const list = commentsByPost.get(comment.post_id) ?? [];
      list.push(comment);
      commentsByPost.set(comment.post_id, list);
      commentIds.push(comment.id);
    }

    const attachmentsResult = await pool.query<ForumAttachmentRow>(
      `SELECT id,
              post_id,
              comment_id,
              uploaded_by,
              file_name,
              mime_type,
              size_bytes,
              storage_key,
              created_at
         FROM forum_attachments
        WHERE post_id = ANY($1::uuid[])
        ORDER BY created_at ASC`,
      [postIds],
    );

    const attachmentsByPost = new Map<string, ForumAttachmentRow[]>();
    for (const attachment of attachmentsResult.rows) {
      if (!attachment.post_id) continue;
      const list = attachmentsByPost.get(attachment.post_id) ?? [];
      list.push(attachment);
      attachmentsByPost.set(attachment.post_id, list);
    }

    const commentAttachmentsByComment = new Map<string, ForumAttachmentRow[]>();
    if (commentIds.length > 0) {
      const commentAttachmentsResult = await pool.query<ForumAttachmentRow>(
        `SELECT id,
                post_id,
                comment_id,
                uploaded_by,
                file_name,
                mime_type,
                size_bytes,
                storage_key,
                created_at
           FROM forum_attachments
          WHERE comment_id = ANY($1::uuid[])
          ORDER BY created_at ASC`,
        [commentIds],
      );
      for (const attachment of commentAttachmentsResult.rows) {
        if (!attachment.comment_id) continue;
        const list = commentAttachmentsByComment.get(attachment.comment_id) ?? [];
        list.push(attachment);
        commentAttachmentsByComment.set(attachment.comment_id, list);
      }
    }

    return postsResult.rows.map((post) =>
      mapPost(
        post,
        commentsByPost.get(post.id) ?? [],
        attachmentsByPost.get(post.id) ?? [],
        commentAttachmentsByComment,
      ),
    );
  }

  async function loadPostOrThrow(ctx: AuthContext, postId: string): Promise<ForumPostResponse> {
    const posts = await loadPosts(ctx, { postId });
    const post = posts[0];
    if (!post) throw new NotFoundError("ForumPost", postId);
    return post;
  }

  async function requirePostOwnerOrAdmin(ctx: AuthContext, postId: string): Promise<void> {
    const result = await pool.query<{ created_by: string | null }>(
      `SELECT created_by
         FROM forum_posts
        WHERE id = $1`,
      [postId],
    );
    const createdBy = result.rows[0]?.created_by;
    if (createdBy === undefined) throw new NotFoundError("ForumPost", postId);
    if (createdBy !== ctx.userId && ctx.userRole !== "admin") {
      throw new ForbiddenError("Only the post owner can modify this post");
    }
  }

  async function requireCommentOwnerOrAdmin(ctx: AuthContext, commentId: string): Promise<string> {
    const result = await pool.query<{ created_by: string | null; post_id: string }>(
      `SELECT created_by, post_id
         FROM forum_comments
        WHERE id = $1`,
      [commentId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("ForumComment", commentId);
    if (row.created_by !== ctx.userId && ctx.userRole !== "admin") {
      throw new ForbiddenError("Only the comment owner can modify this comment");
    }
    return row.post_id;
  }

  async function loadCommentPostIdOrThrow(commentId: string): Promise<string> {
    const result = await pool.query<{ post_id: string }>(
      `SELECT post_id
         FROM forum_comments
        WHERE id = $1`,
      [commentId],
    );
    const postId = result.rows[0]?.post_id;
    if (!postId) throw new NotFoundError("ForumComment", commentId);
    return postId;
  }

  async function handleListPosts(req: Request, ctx: AuthContext): Promise<Response> {
    const posts = await loadPosts(ctx, { sort: sortFromRequest(req) });
    return jsonResponse({ posts });
  }

  async function handleCreatePost(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const title = requiredText(body, "title", 160);
    const postBody = requiredText(body, "body", 5000);
    const kind = optionalKind(body.kind);

    const result = await pool.query<{ id: string }>(
      `INSERT INTO forum_posts (title, body, kind, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [title, postBody, kind, ctx.userId],
    );

    return jsonResponse({ post: await loadPostOrThrow(ctx, result.rows[0]?.id ?? "") }, 201);
  }

  async function handleUpdatePost(req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    await requirePostOwnerOrAdmin(ctx, id);
    const body = await readJsonBody<Record<string, unknown>>(req);
    const title = requiredText(body, "title", 160);
    const postBody = requiredText(body, "body", 5000);
    const kind = optionalKind(body.kind);

    await pool.query(
      `UPDATE forum_posts
          SET title = $1,
              body = $2,
              kind = $3,
              updated_at = now()
        WHERE id = $4`,
      [title, postBody, kind, id],
    );

    return jsonResponse({ post: await loadPostOrThrow(ctx, id) });
  }

  async function handleUpdatePostStatus(req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    if (ctx.userRole !== "admin") {
      throw new ForbiddenError("Only an admin can change a post status");
    }
    const body = await readJsonBody<Record<string, unknown>>(req);
    const status = body.status;
    if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
      throw new ValidationError("status must be open, planned, or done", { status: "invalid" });
    }
    const result = await pool.query(
      `UPDATE forum_posts
          SET status = $1,
              updated_at = now()
        WHERE id = $2`,
      [status, id],
    );
    if (result.rowCount === 0) throw new NotFoundError("ForumPost", id);
    return jsonResponse({ post: await loadPostOrThrow(ctx, id) });
  }

  async function handleDeletePost(_req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    await requirePostOwnerOrAdmin(ctx, id);
    const attachments = await pool.query<{ storage_key: string }>(
      `SELECT storage_key
         FROM forum_attachments
        WHERE post_id = $1
           OR comment_id IN (SELECT id FROM forum_comments WHERE post_id = $1)`,
      [id],
    );

    await pool.query(`DELETE FROM forum_posts WHERE id = $1`, [id]);
    for (const attachment of attachments.rows) {
      await getStorageDriver()
        .delete(attachment.storage_key)
        .catch(() => undefined);
    }

    return jsonResponse({ deleted: true, post_id: id });
  }

  async function handleCreateComment(req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    const body = await readJsonBody<Record<string, unknown>>(req);
    const commentBody = requiredText(body, "body", 3000);
    await loadPostOrThrow(ctx, id);
    await pool.query(
      `INSERT INTO forum_comments (post_id, body, created_by)
       VALUES ($1, $2, $3)`,
      [id, commentBody, ctx.userId],
    );
    return jsonResponse({ post: await loadPostOrThrow(ctx, id) }, 201);
  }

  async function handleUpdateComment(req: Request, ctx: AuthContext, commentId: string): Promise<Response> {
    const id = requireUuid(commentId, "comment_id");
    const postId = await requireCommentOwnerOrAdmin(ctx, id);
    const body = await readJsonBody<Record<string, unknown>>(req);
    const commentBody = requiredText(body, "body", 3000);
    await pool.query(`UPDATE forum_comments SET body = $1 WHERE id = $2`, [commentBody, id]);
    return jsonResponse({ post: await loadPostOrThrow(ctx, postId) });
  }

  async function handleDeleteComment(_req: Request, ctx: AuthContext, commentId: string): Promise<Response> {
    const id = requireUuid(commentId, "comment_id");
    const postId = await requireCommentOwnerOrAdmin(ctx, id);
    const attachments = await pool.query<{ storage_key: string }>(
      `SELECT storage_key
         FROM forum_attachments
        WHERE comment_id = $1`,
      [id],
    );
    await pool.query(`DELETE FROM forum_comments WHERE id = $1`, [id]);
    for (const attachment of attachments.rows) {
      await getStorageDriver()
        .delete(attachment.storage_key)
        .catch(() => undefined);
    }
    return jsonResponse({ post: await loadPostOrThrow(ctx, postId) });
  }

  async function handleUpvote(_req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    await loadPostOrThrow(ctx, id);
    await pool.query(
      `INSERT INTO forum_post_votes (post_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (post_id, user_id) DO NOTHING`,
      [id, ctx.userId],
    );
    return jsonResponse({ post: await loadPostOrThrow(ctx, id) });
  }

  async function handleRemoveUpvote(_req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    await pool.query(`DELETE FROM forum_post_votes WHERE post_id = $1 AND user_id = $2`, [id, ctx.userId]);
    return jsonResponse({ post: await loadPostOrThrow(ctx, id) });
  }

  async function handleUpvoteComment(_req: Request, ctx: AuthContext, commentId: string): Promise<Response> {
    const id = requireUuid(commentId, "comment_id");
    const postId = await loadCommentPostIdOrThrow(id);
    await pool.query(
      `INSERT INTO forum_comment_votes (comment_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (comment_id, user_id) DO NOTHING`,
      [id, ctx.userId],
    );
    return jsonResponse({ post: await loadPostOrThrow(ctx, postId) });
  }

  async function handleRemoveCommentUpvote(_req: Request, ctx: AuthContext, commentId: string): Promise<Response> {
    const id = requireUuid(commentId, "comment_id");
    const postId = await loadCommentPostIdOrThrow(id);
    await pool.query(`DELETE FROM forum_comment_votes WHERE comment_id = $1 AND user_id = $2`, [id, ctx.userId]);
    return jsonResponse({ post: await loadPostOrThrow(ctx, postId) });
  }

  async function handleUploadAttachment(req: Request, ctx: AuthContext, postId: string): Promise<Response> {
    const id = requireUuid(postId, "post_id");
    await requirePostOwnerOrAdmin(ctx, id);

    const contentType = attachmentContentType(req);
    if (!ALLOWED_ATTACHMENT_TYPES.has(contentType)) {
      return jsonResponse({ error: "unsupported_media_type", content_type: contentType }, 415);
    }

    const declaredLength = Number(req.headers.get("Content-Length") ?? 0);
    if (declaredLength > MAX_ATTACHMENT_BYTES) {
      return jsonResponse({ error: "payload_too_large", max_bytes: MAX_ATTACHMENT_BYTES }, 413);
    }
    if (!req.body) throw new ValidationError("Request body required");

    const existing = await pool.query<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM forum_attachments WHERE post_id = $1`,
      [id],
    );
    if (Number(existing.rows[0]?.count ?? 0) >= MAX_ATTACHMENTS_PER_POST) {
      return jsonResponse({ error: "too_many_attachments", max_attachments: MAX_ATTACHMENTS_PER_POST }, 409);
    }

    const attachmentId = randomUUID();
    const fileName = sanitizeFileName(req.headers.get("X-File-Name"));
    const storageKey = buildForumAttachmentKey({ postId: id, attachmentId, originalName: fileName });

    try {
      await getStorageDriver().put(storageKey, req.body, {
        contentType,
        sizeBytes: MAX_ATTACHMENT_BYTES,
      });
    } catch (err) {
      if (err instanceof Error && /exceeds declared size_bytes/.test(err.message)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: MAX_ATTACHMENT_BYTES }, 413);
      }
      throw err;
    }

    const head = await getStorageDriver().head(storageKey);
    if (!head || head.size <= 0) {
      await getStorageDriver()
        .delete(storageKey)
        .catch(() => undefined);
      throw new ValidationError("Uploaded attachment is empty");
    }

    await pool.query(
      `INSERT INTO forum_attachments (id, post_id, uploaded_by, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [attachmentId, id, ctx.userId, fileName, contentType, head.size, storageKey],
    );

    return jsonResponse({ post: await loadPostOrThrow(ctx, id) }, 201);
  }

  async function handleUploadCommentAttachment(req: Request, ctx: AuthContext, commentId: string): Promise<Response> {
    const id = requireUuid(commentId, "comment_id");
    const postId = await requireCommentOwnerOrAdmin(ctx, id);

    const contentType = attachmentContentType(req);
    if (!ALLOWED_ATTACHMENT_TYPES.has(contentType)) {
      return jsonResponse({ error: "unsupported_media_type", content_type: contentType }, 415);
    }

    const declaredLength = Number(req.headers.get("Content-Length") ?? 0);
    if (declaredLength > MAX_ATTACHMENT_BYTES) {
      return jsonResponse({ error: "payload_too_large", max_bytes: MAX_ATTACHMENT_BYTES }, 413);
    }
    if (!req.body) throw new ValidationError("Request body required");

    const existing = await pool.query<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM forum_attachments WHERE comment_id = $1`,
      [id],
    );
    if (Number(existing.rows[0]?.count ?? 0) >= MAX_ATTACHMENTS_PER_POST) {
      return jsonResponse({ error: "too_many_attachments", max_attachments: MAX_ATTACHMENTS_PER_POST }, 409);
    }

    const attachmentId = randomUUID();
    const fileName = sanitizeFileName(req.headers.get("X-File-Name"));
    const storageKey = buildForumCommentAttachmentKey({ commentId: id, attachmentId, originalName: fileName });

    try {
      await getStorageDriver().put(storageKey, req.body, {
        contentType,
        sizeBytes: MAX_ATTACHMENT_BYTES,
      });
    } catch (err) {
      if (err instanceof Error && /exceeds declared size_bytes/.test(err.message)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: MAX_ATTACHMENT_BYTES }, 413);
      }
      throw err;
    }

    const head = await getStorageDriver().head(storageKey);
    if (!head || head.size <= 0) {
      await getStorageDriver()
        .delete(storageKey)
        .catch(() => undefined);
      throw new ValidationError("Uploaded attachment is empty");
    }

    await pool.query(
      `INSERT INTO forum_attachments (id, comment_id, uploaded_by, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [attachmentId, id, ctx.userId, fileName, contentType, head.size, storageKey],
    );

    return jsonResponse({ post: await loadPostOrThrow(ctx, postId) }, 201);
  }

  async function handleDownloadAttachment(req: Request, _ctx: AuthContext, attachmentId: string): Promise<Response> {
    const id = requireUuid(attachmentId, "attachment_id");
    const result = await pool.query<ForumAttachmentRow>(
      `SELECT id,
              post_id,
              comment_id,
              uploaded_by,
              file_name,
              mime_type,
              size_bytes,
              storage_key,
              created_at
         FROM forum_attachments
        WHERE id = $1`,
      [id],
    );
    const attachment = result.rows[0];
    if (!attachment) throw new NotFoundError("ForumAttachment", id);

    const head = await getStorageDriver().head(attachment.storage_key);
    if (!head) throw new NotFoundError("ForumAttachment", id);
    const stream = await getStorageDriver().getStream(attachment.storage_key);
    const disposition = attachment.mime_type.startsWith("image/") ? "inline" : "attachment";
    return new Response(stream, {
      headers: {
        ...sandboxedResponseHeaders(attachment.mime_type, req),
        "Cache-Control": "private, max-age=3600",
        // Ingest admits only raster images inline; every other attachment is already a download.
        "Content-Disposition": `${disposition}; filename="${attachment.file_name.replace(/"/g, "'")}"`,
        "Content-Length": String(head.size),
        "Content-Type": attachment.mime_type,
      },
    });
  }

  return {
    handleListPosts,
    handleCreatePost,
    handleUpdatePost,
    handleUpdatePostStatus,
    handleDeletePost,
    handleCreateComment,
    handleUpdateComment,
    handleDeleteComment,
    handleUpvote,
    handleRemoveUpvote,
    handleUpvoteComment,
    handleRemoveCommentUpvote,
    handleUploadAttachment,
    handleUploadCommentAttachment,
    handleDownloadAttachment,
  };
}
