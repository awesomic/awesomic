/**
 * Files routes — FINAL-PLAN §3.3.3.
 *
 * Chunked upload lifecycle:
 *   POST /api/files/upload-init → creates a durable pending session
 *   PUT /api/files/:id/upload-chunks/:index → stores one bounded chunk
 *   POST /api/files/:id/upload-chunks/complete → queues background assembly
 *
 * Reads:
 *   GET /api/files/:id                  metadata
 *   GET /api/files/:id/download         stream with Content-Disposition
 *   GET /api/files/:id/stream           inline + Range (video)
 *
 * Edits:
 *   PATCH  /api/files/:id               rename / purpose / agent_context /
 *                                        reparent / labels
 *   DELETE /api/files/:id                soft-delete (30-day GC)
 *   POST   /api/files/:id/restore        un-soft-delete
 *   POST   /api/files/:id/text-save      If-Match concurrent-edit gate (409)
 *
 * Version routes + thumbnail + refresh-link land in follow-up slices
 * (annotated inline with TODO). All routes are feature-flag-gated and scoped
 * via `withProjectAccess` + file_id → project_id resolution.
 */

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createProjectAccessMiddleware,
  markResourceTeamResolver,
  type ProjectAccessContext,
  type ProjectIdResolver,
  projectIdFromFileId,
  projectIdFromPath,
  requireProjectsFlag,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import { loadProjectsConfig } from "@/config/projects-config.ts";
import type { PgPool } from "@/db/pool.ts";
import { reportUploadFailure } from "@/monitoring/upload-failure-report.ts";
import { lockProjectFilePaths } from "@/project-files/drive-mirror-files-store.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import {
  PRIVATE_CHAT_FILE_STATUS,
  privateChatFileAccess,
  privateChatFileNameSql,
  privateChatStoredFileName,
  privateChatUploadTarget,
} from "@/project-files/private-chat-files.ts";
import { resolveProjectFolderPath } from "@/project-files/project-file-path.ts";
import { loadProjectStorageUsage } from "@/project-files/project-storage-usage.ts";
import {
  createUploadChunkHandlers,
  createUploadSession,
  reserveUploadQuota,
  UPLOAD_PROTOCOL_METADATA_KEY,
  type UploadSessionRow,
  uploadInitPayload,
} from "@/project-files/upload-chunks.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { externalTalentChatScopeSql } from "@/projects/external-talent-access.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { FILE_LIST_MAX_LIMIT } from "@/shared/file-list-limits.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { buildFileKey, getStorageDriver } from "@/storage/index.ts";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "../lib/workspace-chat-attachment-projection.ts";
import { createFileContentHandlers } from "./files-content-handlers.ts";
import {
  chooseAvailableFileName,
  FILE_LIST_CURSOR_AT_SELECT,
  type FileRow,
  isAllowedMime,
  parseFileListLimit,
  uploadMimeForName,
  validateName,
  validateOptionalUuid,
  validateUuid,
} from "./files-helpers.ts";
import { createFileMutationHandlers } from "./files-mutation-handlers.ts";
import {
  withProjectWorkspaceChatAttachmentLease,
  withProjectWorkspaceMutationLease,
  withProjectWorkspaceRolloutMutationFence,
} from "./workspace-rollout-mutation-fence.ts";

// ────────────────────────────────────────────────────────────────────
// Route factory
// ────────────────────────────────────────────────────────────────────

/**
 * HTTP 507 Insufficient Storage. Returned when a storage write fails because
 * the server disk is full (ENOSPC) — distinct from a generic 500 so the client
 * (and any monitor) can tell "your file was rejected because we're out of
 * space" from an unknown server fault.
 */
interface FilesRouteDependencies {
  artifactsRoot?: string;
  storage?: StorageDriver;
}

export function createFilesRoutes(pool: PgPool, dependencies: FilesRouteDependencies = {}) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  const storage = dependencies.storage ?? getStorageDriver();

  // Patterns match the post-strip path (Caddy + vite strip `/api`).
  const filePattern = /^\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/|$)/i;
  const projectFilesPattern = /^\/projects\/([a-f0-9-]{36})\/files/;
  const projectStoragePattern = /^\/projects\/([a-f0-9-]{36})\/storage$/;
  const linkedSiteSelect = `
       LEFT JOIN LATERAL (
         SELECT s.id,
                s.name,
                s.slug,
                s.status,
                COALESCE(primary_domain.hostname, free_domain.hostname) AS primary_domain,
                CASE
                  WHEN s.active_publish_id IS NOT NULL
                    THEN 'https://' || COALESCE(primary_domain.hostname, free_domain.hostname)
                  ELSE NULL
                END AS published_url
           FROM sites s
           LEFT JOIN site_domains free_domain
             ON free_domain.site_id = s.id
            AND free_domain.kind = 'free_subdomain'
            AND free_domain.is_primary = TRUE
            AND free_domain.status = 'active'
           LEFT JOIN site_domains primary_domain
             ON primary_domain.site_id = s.id
            AND primary_domain.is_primary = TRUE
            AND primary_domain.status = 'active'
          WHERE s.root_file_id = pf.id
            AND s.status <> 'archived'
          ORDER BY s.updated_at DESC, s.id DESC
          LIMIT 1
       ) linked_site ON true`;

  const projectIdFromFilePath: ProjectIdResolver = projectIdFromFileId(pool, filePattern);
  const projectIdFromDeletedFilePath: ProjectIdResolver = projectIdFromFileId(pool, filePattern, {
    includeDeleted: true,
  });

  /**
   * The source chat's title, brief and author are left out for a chat the viewer may not see: a
   * talent on the Marketplace grant sees every file, but not the client's other chats behind them.
   * A null viewer (an internal read) sees every source chat.
   */
  async function loadFile(fileId: string, viewerUserId: string | null = null): Promise<FileRow | null> {
    const r = await pool.query<FileRow>(
      `SELECT pf.id, pf.project_id, pf.parent_folder_id, pf.kind, ${privateChatFileNameSql("pf")} AS name, pf.mime_type, pf.size_bytes,
              pf.storage_backend, pf.storage_path, pf.external_url, pf.purpose, pf.agent_context,
              pf.labels, (pf.metadata - $2::text) AS metadata, pf.source_run_id,
              st.id AS source_task_id,
              st.title AS source_task_title,
              COALESCE(stm.content, '') AS source_task_brief,
              stu.name AS source_task_created_by_name,
              stu.email AS source_task_created_by_email,
              linked_site.id AS site_id,
              linked_site.name AS site_name,
              linked_site.slug AS site_slug,
              linked_site.status AS site_status,
              linked_site.primary_domain AS site_primary_domain,
              linked_site.published_url AS site_published_url,
              pf.current_version_id, pf.upload_status,
              pf.upload_idempotency_key, pf.uploaded_by,
              u.name AS uploaded_by_name,
              u.email AS uploaded_by_email,
              pf.created_at, pf.updated_at, pf.deleted_at, pf.private_chat_id
       FROM project_files pf
       LEFT JOIN runs sr ON sr.id = pf.source_run_id
       LEFT JOIN tasks st ON st.id = sr.task_id AND ${externalTalentChatScopeSql("st", "$3::uuid")}
       LEFT JOIN users stu ON stu.id = st.created_by
       LEFT JOIN LATERAL (
         SELECT content
         FROM task_messages
         WHERE task_id = st.id AND role = 'user' AND message_type = 'text'
         ORDER BY created_at ASC
         LIMIT 1
       ) stm ON true
       ${linkedSiteSelect}
       LEFT JOIN users u ON u.id = pf.uploaded_by
       WHERE pf.id = $1`,
      [fileId, UPLOAD_PROTOCOL_METADATA_KEY, viewerUserId],
    );
    return r.rows[0] ?? null;
  }

  function fileIdFromUrl(req: Request): string {
    const m = new URL(req.url).pathname.match(filePattern);
    if (!m?.[1]) throw new NotFoundError("file", "");
    return m[1];
  }

  function versionNumberFromUrl(req: Request): number {
    const m = new URL(req.url).pathname.match(/\/versions\/(\d+)\/content(?:$|\?)/);
    const n = m ? Number(m[1]) : Number.NaN;
    if (!Number.isInteger(n) || n <= 0) throw new ValidationError("version_number must be a positive integer");
    return n;
  }

  /**
   * A direct-message file is served only to that DM's active members, by the same handler a
   * project file uses; every other file takes `projectRoute` and its project access rules,
   * which never resolve a DM file. Marked like `withProjectAccess`: it resolves the owning team.
   */
  function orPrivateChatFile(
    projectRoute: (req: Request, ctx: AuthContext) => Promise<Response>,
    handler: (req: Request, ctx: ProjectAccessContext) => Promise<Response>,
    options: { sending?: boolean } = {},
  ): (req: Request, ctx: AuthContext) => Promise<Response> {
    return markResourceTeamResolver(async (req: Request, ctx: AuthContext) => {
      const fileId = new URL(req.url).pathname.match(filePattern)?.[1] ?? "";
      const access = await privateChatFileAccess(pool, fileId, ctx.userId);
      if (!access) return projectRoute(req, ctx);
      // The same answer a missing file gets from the project route, so a non-member learns nothing.
      if (!access.member || !ctx.teamId) throw new NotFoundError("project", "not_found");
      // Writing bytes takes the upload rule (may still send in the DM), not just membership.
      if (options.sending) {
        const target = await privateChatUploadTarget(pool, access.chatId, ctx.userId).catch((error: unknown) => {
          if (error instanceof NotFoundError) return null;
          throw error;
        });
        if (!target) throw new NotFoundError("project", "not_found");
      }
      return handler(req, {
        ...ctx,
        teamId: ctx.teamId,
        projectId: access.projectId,
        projectTeamId: access.projectTeamId,
        projectRole: "viewer",
        projectVisibility: "private",
        projectDefaultAccess: "view",
        externalTalent: null,
        privateChatId: access.chatId,
      });
    });
  }

  const contentHandlers = createFileContentHandlers({ pool, fileIdFromUrl, versionNumberFromUrl, loadFile });
  // The mutation handlers mirror a delete or undo into the canonical project
  // tree and read durable bytes back from storage, so they must resolve the
  // same root and driver as every other Files handler built here.
  const mutationHandlers = createFileMutationHandlers({
    pool,
    fileIdFromUrl,
    loadFile,
    artifactsRoot: dependencies.artifactsRoot,
    storage,
  });
  const chunkHandlers = createUploadChunkHandlers(pool, storage, loadFile);

  async function withChunkEndpointLease(
    req: Request,
    ctx: ProjectAccessContext,
    handler: (client?: PoolClient) => Promise<Response>,
  ): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const file = await pool.query<{ purpose: string | null; private_chat_id: string | null }>(
      `SELECT purpose, private_chat_id FROM project_files WHERE id=$1 AND project_id=$2`,
      [fileId, ctx.projectId],
    );
    // A DM file never reaches the project tree: it stages like a chat attachment.
    if (file.rows[0]?.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE || file.rows[0]?.private_chat_id)
      return withProjectWorkspaceChatAttachmentLease(pool, ctx.projectId, (client) => handler(client));
    // A Files upload into a project on its Drive runs under the same admitted
    // mutation lease as its upload-init, so the shared-mode fence lets it write.
    if (await isProjectFilesWriteOnDrive(ctx.projectId))
      return withProjectWorkspaceMutationLease(pool, ctx.projectId, (client) => handler(client));
    return handler();
  }

  // ── GET /api/projects/:project_id/files  (list scoped to project) ────
  async function listFiles(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const url = new URL(req.url);
    // `folder_id=root` lists only the project root; a UUID lists one folder.
    const rawFolderId = url.searchParams.get("folder_id");
    const rootOnly = rawFolderId === "root";
    const folderId = rootOnly ? null : validateOptionalUuid(rawFolderId, "folder_id");
    // Path-named files (`a/b/c.md`) render as virtual folders, so one virtual
    // folder is every name under `<path_prefix>/`. Lets the Files view open a
    // folder without first downloading the whole project.
    const pathPrefix = url.searchParams.get("path_prefix");
    const kindFilter = url.searchParams.get("kind");
    const q = url.searchParams.get("q");
    const cursor = url.searchParams.get("cursor");
    const limit = parseFileListLimit(url.searchParams.get("limit"));
    if (limit === null) return jsonResponse({ error: "invalid_limit", max: FILE_LIST_MAX_LIMIT }, 400);

    const where: string[] = ["pf.project_id = $1", "pf.deleted_at IS NULL", "pf.upload_status = 'active'"];
    const params: unknown[] = [ctx.projectId];

    if (folderId !== null) {
      params.push(folderId);
      where.push(`pf.parent_folder_id = $${params.length}`);
    } else if (rootOnly) {
      where.push("pf.parent_folder_id IS NULL");
    }
    if (pathPrefix) {
      params.push(`${pathPrefix.replace(/[%_\\]/g, "\\$&")}/%`);
      where.push(`pf.name LIKE $${params.length} ESCAPE '\\'`);
    }
    const ALLOWED_KINDS = ["file", "link", "video", "design_md", "generated_artifact"] as const;
    if (kindFilter) {
      if (!(ALLOWED_KINDS as readonly string[]).includes(kindFilter)) {
        return jsonResponse({ error: "invalid_kind", allowed: ALLOWED_KINDS }, 400);
      }
      params.push(kindFilter);
      where.push(`pf.kind = $${params.length}`);
    }
    if (q) {
      // Escape LIKE metacharacters so user input doesn't mass-match via % or _
      const escaped = q.toLowerCase().replace(/[%_\\]/g, "\\$&");
      params.push(`%${escaped}%`);
      where.push(
        `(lower(pf.name) LIKE $${params.length} ESCAPE '\\' OR lower(coalesce(pf.purpose,'')) LIKE $${params.length} ESCAPE '\\')`,
      );
    }
    // Cursor is a compound `<iso>|<uuid>` so the `(updated_at, id)` tuple
    // gives a total order and no page-boundary tie can silently drop rows
    // that share the same updated_at (Codex /review round-16 — 2026-04-22).
    if (cursor) {
      const [cursorTs, cursorId] = cursor.split("|");
      if (!cursorTs || !cursorId || Number.isNaN(Date.parse(cursorTs)) || !/^[a-f0-9-]{36}$/.test(cursorId)) {
        return jsonResponse({ error: "invalid_cursor" }, 400);
      }
      params.push(cursorTs);
      const tsIdx = params.length;
      params.push(cursorId);
      const idIdx = params.length;
      // (updated_at, id) < (cursor_ts, cursor_id) under DESC ordering =
      // strictly "later rows on the same tuple level". Encoded as a row
      // comparison so the planner can use the compound index once added.
      where.push(`(pf.updated_at, pf.id) < ($${tsIdx}::timestamptz, $${idIdx}::uuid)`);
    }

    const metadataKeyIndex = params.length + 1;
    params.push(UPLOAD_PROTOCOL_METADATA_KEY);
    params.push(ctx.userId);
    const viewerIndex = params.length;
    params.push(limit);
    const limitIndex = params.length;
    const files = await pool.query<FileRow & { list_cursor_at: string }>(
      `SELECT pf.id, pf.project_id, pf.parent_folder_id, pf.kind, pf.name, pf.mime_type, pf.size_bytes,
              pf.storage_backend, pf.storage_path, pf.external_url, pf.purpose,
              pf.labels, (pf.metadata - $${metadataKeyIndex}::text) AS metadata, pf.source_run_id,
              ${FILE_LIST_CURSOR_AT_SELECT} AS list_cursor_at,
              st.id AS source_task_id,
              st.title AS source_task_title,
              -- The brief only labels an untitled source chat, so the list sends a
              -- short head of it; agent_context stays on the single-file reads. On
              -- a big project every byte here is multiplied by every file.
              left(COALESCE(stm.content, ''), 200) AS source_task_brief,
              stu.name AS source_task_created_by_name,
              stu.email AS source_task_created_by_email,
              linked_site.id AS site_id,
              linked_site.name AS site_name,
              linked_site.slug AS site_slug,
              linked_site.status AS site_status,
              linked_site.primary_domain AS site_primary_domain,
              linked_site.published_url AS site_published_url,
              pf.current_version_id, pf.upload_status,
              pf.upload_idempotency_key, pf.uploaded_by,
              u.name AS uploaded_by_name,
              u.email AS uploaded_by_email,
              pf.created_at, pf.updated_at, pf.deleted_at
       FROM project_files pf
       LEFT JOIN runs sr ON sr.id = pf.source_run_id
       LEFT JOIN tasks st ON st.id = sr.task_id AND ${externalTalentChatScopeSql("st", `$${viewerIndex}::uuid`)}
       LEFT JOIN users stu ON stu.id = st.created_by
       LEFT JOIN LATERAL (
         SELECT content
         FROM task_messages
         WHERE task_id = st.id AND role = 'user' AND message_type = 'text'
         ORDER BY created_at ASC
         LIMIT 1
       ) stm ON true
       ${linkedSiteSelect}
       LEFT JOIN users u ON u.id = pf.uploaded_by
       WHERE ${where.join(" AND ")}
       ORDER BY pf.updated_at DESC, pf.id DESC
       LIMIT $${limitIndex}`,
      params,
    );
    // The cursor keeps the row's microseconds: one sync batch shares a single
    // timestamp, and a millisecond cursor skipped the rest of that batch.
    const last = files.rows[limit - 1];
    const nextCursor = files.rows.length === limit && last ? `${last.list_cursor_at}|${last.id}` : null;
    return jsonResponse({
      files: files.rows.map(({ list_cursor_at: _cursorAt, ...file }) => file),
      next_cursor: nextCursor,
    });
  }

  // ── GET /api/projects/:project_id/storage  (bytes used, by kind and folder) ──
  async function storageUsage(_req: Request, ctx: ProjectAccessContext): Promise<Response> {
    return jsonResponse(await loadProjectStorageUsage(pool, ctx.projectId));
  }

  // ── POST /api/files/upload-init ───────────────────────────────────────
  /** Every refused or failed upload start reaches Sentry with its file and reason (issue #5038). */
  async function uploadInit(req: Request, ctx: AuthContext): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    let response: Response;
    try {
      response = await startUpload(body, ctx);
    } catch (error) {
      const status = error instanceof WorkerError ? error.statusCode : 500;
      reportUploadInitFailure(body, ctx, status, error instanceof WorkerError ? error.code : "unexpected_error");
      throw error;
    }
    if (response.status >= 400) {
      const payload = (await response
        .clone()
        .json()
        .catch(() => null)) as { error?: unknown } | null;
      const code = typeof payload?.error === "string" ? payload.error : `http_${response.status}`;
      reportUploadInitFailure(body, ctx, response.status, code);
    }
    return response;
  }

  async function startUpload(body: Record<string, unknown>, ctx: AuthContext): Promise<Response> {
    await requireProjectsFlag(pool, ctx.teamId);
    // A DM upload names its chat instead of a project: it is stored privately in the DM team's
    // inbox project, readable only by the DM's members, and never listed as a project file.
    const privateChatId = body.chat_id === undefined ? null : validateUuid(body.chat_id, "chat_id");
    if (privateChatId !== null && body.project_id !== undefined)
      throw new ValidationError("send either project_id or chat_id, not both");
    const privateTarget = privateChatId ? await privateChatUploadTarget(pool, privateChatId, ctx.userId) : null;
    const projectId = privateTarget?.projectId ?? validateUuid(body.project_id, "project_id");
    const parentFolderId = validateOptionalUuid(body.parent_folder_id, "parent_folder_id");
    if (privateChatId !== null && parentFolderId !== null)
      throw new ValidationError("direct message files cannot target a Files folder");
    const requestedName = validateName(body.name);
    // `application/octet-stream` is NOT on the allowlist (see
    // ALLOWED_MIME_EXACT rationale above); require the caller to declare a
    // real MIME so the allowlist actually constrains content.
    // An Illustrator `.ai` is stored as the PDF it carries, whatever the browser
    // reported (usually `application/postscript`); assembly refuses it unless
    // the bytes really start with `%PDF`.
    const mime = uploadMimeForName(requestedName, typeof body.mime_type === "string" ? body.mime_type : "");
    if (!isAllowedMime(mime)) {
      return jsonResponse({ error: "unsupported_media_type", mime_type: mime }, 415);
    }
    const sizeBytes = typeof body.size_bytes === "number" ? body.size_bytes : Number(body.size_bytes);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new ValidationError("size_bytes must be a positive number");
    }
    const cfg = loadProjectsConfig();
    if (sizeBytes > cfg.maxUploadBytes) {
      return jsonResponse({ error: "payload_too_large", max_bytes: cfg.maxUploadBytes }, 413);
    }

    const idempotencyKey = validateUuid(body.idempotency_key, "idempotency_key");
    const uploadPurpose =
      privateChatId === null && body.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE ? CHAT_ATTACHMENT_UPLOAD_PURPOSE : null;
    if (uploadPurpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE && parentFolderId !== null) {
      throw new ValidationError("chat attachments cannot target a Files folder");
    }

    // Middleware-equivalent for this composite route: the body carries the project. A DM
    // upload was authorized by DM membership above; project access plays no part in it.
    let projectTeamId: string;
    if (privateTarget) projectTeamId = privateTarget.projectTeamId;
    else {
      const access = await resolveProjectAccess(pool, projectId, ctx);
      if (!access || !accessRoleAllows(access.role, "edit")) {
        throw new NotFoundError("project", projectId);
      }
      projectTeamId = access.teamId;
    }
    const stageUpload = async (db: Pick<PgPool, "query">): Promise<Response> => {
      const replayResponse = async (fileId: string) => {
        const result = await db.query<
          UploadSessionRow & {
            size_bytes: string;
            uploaded_by: string | null;
            upload_status: string;
            mime_type: string | null;
            parent_folder_id: string | null;
            purpose: string | null;
            private_chat_id: string | null;
          }
        >(
          `SELECT s.*, f.size_bytes, f.uploaded_by, f.upload_status, f.mime_type, f.parent_folder_id, f.purpose,
                  f.private_chat_id
             FROM project_file_upload_sessions s
             JOIN project_files f ON f.id = s.file_id
            WHERE s.file_id = $1 AND s.project_id = $2`,
          [fileId, projectId],
        );
        const session = result.rows[0];
        const uploadStatusMatches =
          session?.state === "ready"
            ? session.upload_status === (privateChatId ? PRIVATE_CHAT_FILE_STATUS : "active") ||
              session.upload_status === "pending"
            : session?.upload_status === "pending";
        if (
          !session ||
          session.uploader_id !== ctx.userId ||
          session.uploaded_by !== ctx.userId ||
          Number(session.declared_size_bytes) !== sizeBytes ||
          Number(session.size_bytes) !== sizeBytes ||
          session.mime_type !== mime ||
          session.parent_folder_id !== parentFolderId ||
          session.purpose !== uploadPurpose ||
          session.private_chat_id !== privateChatId ||
          !uploadStatusMatches
        ) {
          return jsonResponse({ error: "upload_session_unavailable" }, 409);
        }
        return jsonResponse(uploadInitPayload(fileId, session));
      };
      // Cross-project parent_folder guard. The DB FK only ensures the folder
      // exists, not that it belongs to THIS project — without this check a
      // file in project A can be parented to a folder in project B and
      // disappear from both project listings (Codex /review P1 — 2026-04-22).
      if (parentFolderId !== null) {
        const folderCheck = await db.query<{ project_id: string }>(
          `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
          [parentFolderId],
        );
        if (!folderCheck.rows[0] || folderCheck.rows[0].project_id !== projectId) {
          throw new NotFoundError("parent_folder", parentFolderId);
        }
      }

      // Idempotency replay: same key → return the existing file row.
      // Scoped to project_id so a key from team A cannot leak team B file IDs.
      const existing = await db.query<FileRow>(
        `SELECT id FROM project_files WHERE upload_idempotency_key = $1 AND project_id = $2`,
        [idempotencyKey, projectId],
      );
      if (existing.rows[0]) {
        return replayResponse(existing.rows[0].id);
      }

      if (!ctx.teamId) throw new NotFoundError("project", projectId);
      const quota = await reserveUploadQuota(db, {
        uploaderId: ctx.userId,
        projectId,
        declaredSizeBytes: sizeBytes,
      });
      if (quota) {
        // A concurrent idempotent winner may have committed while this request
        // waited for the quota locks. Replay it instead of charging it twice.
        const winner = await db.query<{ id: string }>(
          `SELECT id FROM project_files WHERE upload_idempotency_key = $1 AND project_id = $2`,
          [idempotencyKey, projectId],
        );
        if (winner.rows[0]) return replayResponse(winner.rows[0].id);
        return jsonResponse({ error: "upload_capacity_reached", scope: quota }, 429);
      }
      let name: string;
      // Codex /review round-13 (2026-04-22): SELECT-then-INSERT is not
      // race-safe — two concurrent retries with the same idempotency key
      // can both miss the probe, then one hits 23505 on the unique index
      // and returns 500 instead of replaying the existing file/session contract.
      // `ON CONFLICT (project_id, upload_idempotency_key) DO NOTHING RETURNING id`
      // turns that into "insert wins → new row; insert skipped → re-SELECT
      // the racing winner's row and reply with its file_id". Idempotency
      // becomes the loser's replay path.
      // Stamp `metadata.source_path` at upload time so the row carries its own
      // full project-relative path from creation instead of relying on a
      // runtime folder-chain join (project-file-path.ts) on every read. Folder
      // resolution only depends on `parentFolderId`, which is fixed across
      // idempotency retries, so it is looked up once outside the loop.
      const folderPath = parentFolderId !== null ? await resolveProjectFolderPath(db, projectId, parentFolderId) : null;
      // An upload placing its bytes under a free name holds this exclusively
      // from reading the folder's names to committing its own: a name chosen
      // here then never lands between its read and its row rename.
      await lockProjectFilePaths(db, projectId, "shared");
      let idempotencyReplay = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const fileId = randomUUID();
        // A DM file is stored under a fresh random key, so it never takes a name a project file or
        // an agent's write wants, never learns which names the project holds, and its name cannot
        // be probed from its id.
        if (privateChatId !== null) name = privateChatStoredFileName(randomUUID(), requestedName);
        else {
          const existingNames = await db.query<{ name: string }>(
            `SELECT name FROM project_files
           WHERE project_id = $1
             AND COALESCE(parent_folder_id, '00000000-0000-0000-0000-000000000000'::uuid)
               = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
             AND deleted_at IS NULL`,
            [projectId, parentFolderId],
          );
          name = chooseAvailableFileName(
            requestedName,
            existingNames.rows.map((row) => row.name),
          );
        }

        const storagePath = buildFileKey({
          teamId: projectTeamId,
          projectId,
          fileId,
          versionNumber: 1,
          originalName: name,
        });
        const sourcePath = folderPath ? `${folderPath}/${name}` : name;
        try {
          const insertRes = await db.query<{ id: string }>(
            `INSERT INTO project_files (
             id, project_id, parent_folder_id, kind, name, mime_type, size_bytes,
             storage_path, upload_status, upload_idempotency_key, uploaded_by, purpose, metadata
             , private_chat_id, private_chat_file_name
           ) VALUES ($1, $2, $3, 'file', $4, $5, $6, $7, 'pending', $8, $9, $10,
             CASE WHEN $12::uuid IS NULL THEN jsonb_build_object('source_path', $11::text) ELSE '{}'::jsonb END,
             $12, CASE WHEN $12::uuid IS NULL THEN NULL ELSE $13::text END)
           ON CONFLICT (project_id, upload_idempotency_key)
             WHERE upload_idempotency_key IS NOT NULL
             DO NOTHING
           RETURNING id`,
            [
              fileId,
              projectId,
              parentFolderId,
              name,
              mime,
              sizeBytes,
              storagePath,
              idempotencyKey,
              ctx.userId || null,
              uploadPurpose,
              sourcePath,
              privateChatId,
              requestedName,
            ],
          );
          if (insertRes.rows[0]) {
            const session = await createUploadSession(db, {
              fileId,
              projectId,
              uploaderId: ctx.userId,
              declaredSizeBytes: sizeBytes,
            });
            return jsonResponse(uploadInitPayload(fileId, session), 201);
          }
          idempotencyReplay = true;
          break;
        } catch (err) {
          const code = err && typeof err === "object" && "code" in err ? (err as { code: string }).code : null;
          const constraint =
            err && typeof err === "object" && "constraint" in err
              ? (err as { constraint?: string }).constraint
              : undefined;
          if (code === "23505" && constraint === "idx_project_files_unique_name") {
            continue;
          }
          throw err;
        }
      }
      if (!idempotencyReplay) {
        return jsonResponse({ error: "conflict", message: "could not allocate a unique file name; retry upload" }, 409);
      }

      // Conflict: another concurrent init won the race. Look up its row and
      // return the same replay shape as the SELECT-hit branch above.
      const winner = await db.query<{ id: string }>(
        `SELECT id FROM project_files WHERE upload_idempotency_key = $1 AND project_id = $2`,
        [idempotencyKey, projectId],
      );
      const winnerId = winner.rows[0]?.id;
      if (!winnerId) {
        // ON CONFLICT fired but no row exists under this key. Cannot happen
        // given the partial-unique index; surface a 500 so it's visible
        // rather than silently retrying.
        throw new Error("upload-init race lost but no winner row found");
      }
      return replayResponse(winnerId);
    };
    // A DM file never reaches the project tree, so it takes the staging lease chat attachments use.
    if (uploadPurpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE || privateChatId !== null) {
      return withProjectWorkspaceChatAttachmentLease(pool, projectId, (client) => stageUpload(client));
    }
    return withProjectWorkspaceMutationLease(pool, projectId, (client) => stageUpload(client));
  }

  /** The declared file of a refused upload start: the body is the caller's, so each field is checked. */
  function reportUploadInitFailure(body: Record<string, unknown>, ctx: AuthContext, status: number, code: string) {
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    // Only a number or a numeric string: coercing any other caller value could throw here and
    // replace the answer already decided with a 500.
    const rawSize = body.size_bytes;
    const size = typeof rawSize === "number" || typeof rawSize === "string" ? Number(rawSize) : Number.NaN;
    const chatId = text(body.chat_id);
    const chatAttachment = chatId === null && body.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE;
    let uploadPurpose: string = chatAttachment ? CHAT_ATTACHMENT_UPLOAD_PURPOSE : "project_file";
    if (chatId !== null) uploadPurpose = "private_chat_file";
    reportUploadFailure({
      stage: "upload_init",
      reason: code,
      refused: status < 500,
      files: [
        {
          name: text(body.name) ?? "",
          mimeType: text(body.mime_type),
          sizeBytes: Number.isFinite(size) ? size : null,
        },
      ],
      userId: ctx.userId,
      teamId: ctx.teamId,
      projectId: text(body.project_id),
      chatId,
      uploadPurpose,
      taskKind: chatAttachment ? "agent" : null,
      attemptId: text(body.idempotency_key),
      httpStatus: status,
    });
  }

  /** A chunk route: project editors upload into project files, a DM's members into its files. */
  function chunkRoute(
    handler: (req: Request, ctx: ProjectAccessContext, client?: PoolClient) => Promise<Response>,
    options: { sending?: boolean } = {},
  ): (req: Request, ctx: AuthContext) => Promise<Response> {
    const leased = (req: Request, ctx: ProjectAccessContext) =>
      withChunkEndpointLease(req, ctx, (client) => handler(req, ctx, client));
    return orPrivateChatFile(withProjectAccess(projectIdFromFilePath, "edit")(leased), leased, options);
  }

  return {
    listFiles: withProjectAccess(projectIdFromPath(projectFilesPattern))(listFiles),
    storageUsage: withProjectAccess(projectIdFromPath(projectStoragePattern))(storageUsage),
    uploadInit,
    uploadChunk: chunkRoute((req, ctx, client) => chunkHandlers.putChunk(req, ctx, client), { sending: true }),
    uploadChunkComplete: chunkRoute((req, ctx, client) => chunkHandlers.complete(req, ctx, client), { sending: true }),
    uploadChunkStatus: chunkRoute((req, ctx, client) => chunkHandlers.status(req, ctx, client)),
    uploadChunkCancel: chunkRoute((req, ctx, client) => chunkHandlers.cancel(req, ctx, client)),
    getFile: orPrivateChatFile(
      withProjectAccess(projectIdFromFilePath)(contentHandlers.getFile),
      contentHandlers.getFile,
    ),
    updateFile: withProjectAccess(
      projectIdFromFilePath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, mutationHandlers.updateFile)),
    // Delete and its undo run under shared workspace mode. Neither writes a
    // path, which is what the shared-mode refusal exists to prevent, and both
    // halves of the round trip already hold: the handler mirrors the change into
    // the workspace, and workspace-sync refuses to revive a row the user
    // deleted. Every other admission check still applies.
    deleteFile: withProjectAccess(
      projectIdFromDeletedFilePath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, mutationHandlers.deleteFile, { allowUnderWorkspaceModel: true })),
    restoreFile: withProjectAccess(
      projectIdFromDeletedFilePath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, mutationHandlers.restoreFile, { allowUnderWorkspaceModel: true })),
    download: orPrivateChatFile(
      withProjectAccess(projectIdFromFilePath)(contentHandlers.download),
      contentHandlers.download,
    ),
    stream: orPrivateChatFile(withProjectAccess(projectIdFromFilePath)(contentHandlers.stream), contentHandlers.stream),
    textSave: withProjectAccess(
      projectIdFromFilePath,
      "edit",
    )(withProjectWorkspaceRolloutMutationFence(pool, contentHandlers.textSave)),
    listVersions: withProjectAccess(projectIdFromFilePath)(contentHandlers.listVersions),
    versionContent: withProjectAccess(projectIdFromFilePath)(contentHandlers.versionContent),
  };
}

// Exported for tests.
export {
  chooseAvailableFileName,
  isAllowedMime,
  prepareSvgUploadBytes,
  resolveLegacyGeneratedArtifactPath,
  safeInlineContentType,
} from "./files-helpers.ts";
