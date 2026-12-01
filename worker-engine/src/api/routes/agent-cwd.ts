/**
 * cwd API — read/write files in the agent's task workspace.
 *
 *   GET    /agent/sessions/:id/files                — list tree
 *   GET    /agent/sessions/:id/files/<rel/path>     — read one file
 *   PUT    /agent/sessions/:id/files/<rel/path>     — write one file (user edit)
 *   GET    /agent/sessions/:id/file-shares/<rel>    — read file visibility
 *   PATCH  /agent/sessions/:id/file-shares/<rel>    — set private/team/public
 *
 * Path sandboxing:
 *   The handler resolves the requested rel-path against the session's
 *   cwd_path and rejects anything that escapes (`..`, absolute paths,
 *   symlinks pointing outside). Matches the security envelope of the
 *   v1 `artifact-editor` route.
 *
 * `PUT` exists so the UI's design.md / brief.md editor can persist user
 * edits without going through the chat (the same file the agent sees on
 * its next turn).
 */

import { closeSync } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, posix, relative, resolve } from "node:path";
import {
  type ArtifactBundleBoundary,
  type ArtifactDiscoveryTree,
  inspectArtifactBundleBoundary,
  MAX_ARTIFACT_BUNDLE_DEPTH,
} from "@/agent/artifact-discovery.ts";
import {
  DIRECTORY_OPEN_FLAGS,
  type DirectoryBoundRegularFileStat,
  openDirectoryPathAt,
  openFileForReadAt,
  readFileAtBoundedResult,
  replaceFileInDirectoryIfBound,
  writeFileInDirectoryAt,
} from "@/agent/directory-fd.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { detectMime, listWorkspaceFiles, resolveExistingChatContextForTaskWorkspace } from "@/agent/workspace.ts";
import {
  hasTrustedWorkspaceDurableReadProvenance,
  syncWorkspaceFileToProjectFiles,
  type WorkspaceFileSyncCommit,
} from "@/agent/workspace-sync.ts";
import { type OpenFileBelowRoot, openRegularFileBelow, streamOpenedFile } from "@/api/lib/descriptor-bound-file.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionEditor, requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import {
  AGENT_CWD_MISS_REASONS,
  type AgentCwdMissReason,
  WorkspaceFileMissError,
} from "@/api/routes/agent-cwd-miss-reason.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { buildProjectFileReadyEvent, type ProjectEventBus } from "@/events/project-event-bus.ts";
import { openFilesWrite, readDriveFileIfAwake } from "@/project-files/drive-write-through.ts";
import {
  createProjectTreeFilesSource,
  filesArtifactDiscoveryTree,
  type ProjectTreeFilesSource,
  readStoredBytes,
  sessionTreeIsOnDrive,
} from "@/project-files/project-tree-files-source.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { PROJECT_DRIVE_INLINE_READ_MAX_BYTES } from "@/sandbox/project-drive-access.ts";
import {
  ForbiddenError,
  isValidUUID,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  WorkerError,
} from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { publicAgentPreviewPath } from "@/shared/public-agent-preview-path.ts";
import { isPublicIndexAssetPath, isPublicPresentationDeckAssetPath } from "@/shared/public-page-assets.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  checkDriveProjectSave,
  type DrivePlacement,
  filesCopyOfRead,
  lockSessionFileForSave,
  placeSessionFileOnDrive,
  writeHostFileIfUnchanged,
} from "./agent-cwd-conditional-write.ts";
import { findDriveProjectFile, listDriveProjectFiles } from "./agent-cwd-drive-files.ts";
import { createSharedPageLoads, readHostProjectText, SHARED_PAGE_TEXT_MAX_BYTES } from "./agent-cwd-page-shares.ts";
import { realPathInside, sanitizeRel } from "./agent-cwd-paths.ts";
import {
  type AgentCwdPlatformPathDecision,
  type AgentCwdPlatformPathOperation,
  agentCwdPlatformPathDecision,
} from "./agent-cwd-platform-path-policy.ts";
import { assertWritePrecondition, parseWriteIfMatch } from "./agent-cwd-write-precondition.ts";
import { scheduleOgScreenshot } from "./og-screenshot.ts";
import { FETCH_DEST_HEADER, isTopLevelDocumentRequest, sandboxedResponseHeaders } from "./sandbox-csp.ts";

const MAX_PUT_BYTES = 8 * 1024 * 1024;
/**
 * Document types a top-level visit redirects to the Studio share page, which frames them
 * (`ui/src/lib/public-agent-preview-content.ts`). Images, video and PDF stay raw on a direct
 * visit: the browser's own viewer shows them inert, and the share page embeds them by URL.
 */
const SHARE_PAGE_DOCUMENT_TYPES: ReadonlySet<string> = new Set(["text/html", "text/markdown"]);
export const SESSION_FILE_EDIT_IN_PROGRESS = "SESSION_FILE_EDIT_IN_PROGRESS";
export const SESSION_FILE_SYNC_FAILED = "SESSION_FILE_SYNC_FAILED";
export const SESSION_FILE_PARTIAL_COMMIT = "SESSION_FILE_PARTIAL_COMMIT";
const AGENT_CWD_WRITE_PERSISTENCE = {
  durable: "durable",
  workspaceOnly: "workspace_only",
} as const;
const ACTIVE_SESSION_FILE_EDIT_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "awaiting_user",
  "compacting",
]);
const log = createLogger("agent-cwd");
const FILE_VISIBILITIES = new Set(["private", "team", "public"] as const);

export type AgentSessionFileVisibility = "private" | "team" | "public";

interface SessionAccessRow {
  task_id: string;
  cwd_path: string;
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  chat_context_slug: string | null;
}

function sessionTaskSeed(row: SessionAccessRow) {
  return { id: row.task_id, createdBy: row.created_by, teamId: row.team_id, projectId: row.project_id };
}

interface LockedWritableSessionRow {
  id: string;
  task_id: string;
  cwd_path: string;
  status: string;
  chat_context_slug: string | null;
}

interface AgentCwdWriteDeps {
  syncWorkspaceFile?: typeof syncWorkspaceFileToProjectFiles;
  writeWorkspaceFileAt?: (
    parentFd: number,
    fileName: string,
    data: Buffer,
  ) => DirectoryBoundRegularFileStat | Promise<DirectoryBoundRegularFileStat>;
  removeWorkspaceFileAt?: (
    parentFd: number,
    fileName: string,
    expected: DirectoryBoundRegularFileStat,
    expectedBytes: Buffer,
    replacement: Buffer | null,
  ) => boolean | Promise<boolean>;
  projectEvents?: Pick<ProjectEventBus, "publish">;
  openReadableFileAt?: OpenFileBelowRoot;
}

interface FileShareRow {
  path: string;
  visibility: AgentSessionFileVisibility;
}

interface ReadableFileAccess {
  session: SessionAccessRow;
  safePath: string;
  visibility: AgentSessionFileVisibility;
}

interface FileVisibilityResolution {
  visibility: AgentSessionFileVisibility;
  manifestExcludedFromPublic: boolean;
}

async function prospectiveRealPathInside(cwdPath: string, absPath: string): Promise<string> {
  let existingCandidate = absPath;
  const missingSegments: string[] = [];
  for (;;) {
    try {
      return resolve(await realPathInside(cwdPath, existingCandidate), ...missingSegments);
    } catch (error) {
      if (!isFsError(error, "ENOENT")) throw error;
      const parent = dirname(existingCandidate);
      if (parent === existingCandidate) throw error;
      missingSegments.unshift(basename(existingCandidate));
      existingCandidate = parent;
    }
  }
}

function requireSingleLinkPublicFile(access: ReadableFileAccess, file: { nlink: number }, requestedPath: string): void {
  // realpath cannot reveal that an ordinary-looking public asset shares an
  // inode with private workspace content, so public multi-link files fail closed.
  if (access.visibility === "public" && file.nlink > 1) {
    throw new NotFoundError("File", requestedPath);
  }
}

async function openValidatedReadableFile(
  cwdPath: string,
  canonicalPath: string,
  access: ReadableFileAccess,
  requestedPath: string,
  openReadableFileAt: OpenFileBelowRoot,
): Promise<{ fd: number; size: number }> {
  const opened = await openRegularFileBelow(cwdPath, canonicalPath, openReadableFileAt);
  if (!opened) throw new NotFoundError("File", requestedPath);
  try {
    requireSingleLinkPublicFile(access, opened, requestedPath);
    requireSingleLinkFile(opened);
  } catch (error) {
    closeSync(opened.fd);
    throw error;
  }
  return { fd: opened.fd, size: opened.size };
}

function requirePlatformPathAccess(
  operation: AgentCwdPlatformPathOperation,
  requestedPath: string,
  resolvedPath: string,
  ownChatContextSlug: string | null,
): AgentCwdPlatformPathDecision {
  const decision = agentCwdPlatformPathDecision({
    operation,
    requestedPath,
    resolvedPath,
    ownChatContextSlug,
  });
  if (decision === "deny") {
    throw new ForbiddenError("Platform-managed workspace files are not available through this route");
  }
  return decision;
}

async function requireResolvedPlatformPathAccess(
  operation: AgentCwdPlatformPathOperation,
  cwdPath: string,
  requestedPath: string,
  resolvedTarget: string,
  ownChatContextSlug: string | null,
): Promise<AgentCwdPlatformPathDecision> {
  const resolvedPath = relative(await realpath(cwdPath), resolvedTarget);
  return requirePlatformPathAccess(operation, requestedPath, resolvedPath, ownChatContextSlug);
}

function requireSingleLinkFile(file: { nlink: number }): void {
  // realpath cannot reveal that an ordinary-looking hard link shares an inode
  // with protected platform state, so fail closed for multi-link files.
  if (file.nlink > 1) {
    throw new ForbiddenError("Hard-linked workspace files are not available through this route");
  }
}

async function isSingleLinkWorkspaceFile(cwdPath: string, relPath: string): Promise<boolean> {
  const file = await stat(resolve(cwdPath, relPath)).catch(() => null);
  return file?.isFile() === true && file.nlink === 1;
}

export function createAgentCwdHandler(
  pool: PgPool,
  store: AgentSessionStore,
  scheduleScreenshot: (sessionId: string, file: string) => void = scheduleOgScreenshot,
  storage: StorageDriver = getStorageDriver(),
  writeDeps: AgentCwdWriteDeps = {},
) {
  const openReadableFileAt = writeDeps.openReadableFileAt ?? openFileForReadAt;
  const sharedPageLoads = createSharedPageLoads();

  async function loadSessionAccess(sessionId: string): Promise<SessionAccessRow> {
    const result = await pool.query<SessionAccessRow>(
      `SELECT s.task_id, s.cwd_path, t.created_by, t.team_id, t.project_id,
              c.slug AS chat_context_slug
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
         LEFT JOIN task_chat_contexts c ON c.task_id = s.task_id
        WHERE s.id = $1`,
      [sessionId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("Session", sessionId);
    return row;
  }

  async function loadExactFileShare(sessionId: string, relPath: string): Promise<AgentSessionFileVisibility | null> {
    const result = await pool.query<{ visibility: AgentSessionFileVisibility }>(
      `SELECT visibility
         FROM agent_session_file_shares
        WHERE session_id = $1 AND path = $2`,
      [sessionId, relPath],
    );
    return result.rows[0]?.visibility ?? null;
  }

  async function loadPublicIndexShares(sessionId: string): Promise<FileShareRow[]> {
    const result = await pool.query<FileShareRow>(
      `SELECT path, visibility
         FROM agent_session_file_shares
        WHERE session_id = $1 AND visibility = 'public'`,
      [sessionId],
    );
    return result.rows;
  }

  async function loadFileShares(sessionId: string): Promise<FileShareRow[]> {
    const result = await pool.query<FileShareRow>(
      `SELECT path, visibility
         FROM agent_session_file_shares
        WHERE session_id = $1`,
      [sessionId],
    );
    return result.rows;
  }

  async function resolveFileVisibility(
    sessionId: string,
    session: SessionAccessRow,
    relPath: string,
  ): Promise<FileVisibilityResolution> {
    const exact = await loadExactFileShare(sessionId, relPath);
    if (exact && exact !== "public") {
      return { visibility: exact, manifestExcludedFromPublic: false };
    }
    const publicShares = await loadPublicIndexShares(sessionId);
    const boundaryByBundleRoot = new Map<string, Promise<ArtifactBundleBoundary | null>>();
    let chatContextRoot: Promise<string | null> | null = null;
    // A Drive project's deck manifests and shared pages are read from Files, not its frozen host folder.
    const projectId = session.project_id;
    let driveFiles: Promise<ProjectTreeFilesSource | undefined> | null = null;
    const projectDriveFiles = () =>
      (driveFiles ??= (async () =>
        projectId && (await sessionTreeIsOnDrive(projectId, session.cwd_path))
          ? createProjectTreeFilesSource(pool, storage, projectId)
          : undefined)());
    const projectTree = async (): Promise<ArtifactDiscoveryTree | undefined> => {
      const source = await projectDriveFiles();
      return source ? filesArtifactDiscoveryTree(source) : undefined;
    };
    let withheld: Promise<Set<string>> | null = null;
    const readProjectText = async (path: string): Promise<string | null> => {
      // A stylesheet or script its owner kept private is not expanded either.
      withheld ??= loadFileShares(sessionId).then(
        (shares) => new Set(shares.filter((share) => share.visibility !== "public").map((share) => share.path)),
      );
      if ((await withheld).has(path)) return null;
      const source = await projectDriveFiles();
      if (!source) return readHostProjectText(session.cwd_path, path);
      // An unreadable page or stylesheet loads nothing, so it shares nothing.
      const bytes = await source.read(path, SHARED_PAGE_TEXT_MAX_BYTES).catch(() => null);
      return bytes ? bytes.toString("utf-8") : null;
    };
    const inspectBoundary = (bundleRoot: string): Promise<ArtifactBundleBoundary | null> => {
      const existing = boundaryByBundleRoot.get(bundleRoot);
      if (existing) return existing;
      const pending = (async () => {
        if (bundleRoot || !projectId) {
          return inspectArtifactBundleBoundary(session.cwd_path, bundleRoot, { tree: await projectTree() });
        }
        chatContextRoot ??= resolveExistingChatContextForTaskWorkspace(pool, session.task_id, session.cwd_path);
        return inspectArtifactBundleBoundary(session.cwd_path, bundleRoot, {
          chatContextRoot: await chatContextRoot,
          tree: await projectTree(),
        });
      })();
      boundaryByBundleRoot.set(bundleRoot, pending);
      return pending;
    };
    let manifestExcludedFromPublic = false;
    for (const share of publicShares) {
      const presentationBundleRoot = presentationBundleRootFromSlideIndex(share.path);
      if (presentationBundleRoot !== null) {
        if (!isPublicPresentationDeckPath(relPath, presentationBundleRoot)) continue;
        if (await hasNestedArtifactBundleBoundary(relPath, presentationBundleRoot, inspectBoundary)) {
          continue;
        }
        const requestedSlide = presentationSlideIndexPath(relPath, presentationBundleRoot);
        const declaredSlides = (await inspectBoundary(presentationBundleRoot))?.declaredSlidePaths;
        if (declaredSlides && requestedSlide && !declaredSlides.includes(requestedSlide)) {
          manifestExcludedFromPublic = true;
          continue;
        }
        return { visibility: "public", manifestExcludedFromPublic: false };
      }
      const coverage = sharedIndexCoverage(relPath, share.path);
      if (coverage === "covered") return { visibility: "public", manifestExcludedFromPublic: false };
    }
    // Any shared page, whatever its name or folder, shares what it loads. Only an
    // asset can be among those files, so nothing else pays for the walk.
    if (isPublicIndexAssetPath(relPath)) {
      const sharedPaths = publicShares
        .filter((share) => presentationBundleRootFromSlideIndex(share.path) === null)
        .map((share) => share.path);
      if ((await sharedPageLoads(sessionId, sharedPaths, readProjectText)).has(relPath)) {
        return { visibility: "public", manifestExcludedFromPublic: false };
      }
    }
    return {
      visibility: "team",
      manifestExcludedFromPublic,
    };
  }

  async function canReadSharedFile(
    row: SessionAccessRow,
    ctx: AuthContext,
    visibility: AgentSessionFileVisibility,
  ): Promise<boolean> {
    // Per-file `public` escalates above project access (chatless preview);
    // `private` de-escalates to owner-only (an explicit owner choice to hide a
    // file even from the project). Everything else (the default `team`) defers
    // to the unified project access model — collaborators + visibility — so a
    // private project's preview reaches its collaborators but not unrelated
    // teammates (§37 Bug A + the preview half of Bug B).
    if (visibility === "public") return true;
    if (!ctx.userId) return false;
    if (ctx.userRole === "admin") return true;
    if (visibility === "private" && row.created_by !== ctx.userId) return false;
    return authorizeTaskAccess(pool, sessionTaskSeed(row), ctx, "view");
  }

  // Owner-only, and the owner must still hold the task: a removed cross-team
  // collaborator could otherwise publish their old chat's files.
  async function requireFileShareManager(row: SessionAccessRow, ctx: AuthContext): Promise<void> {
    if (!ctx.userId) throw new UnauthorizedError("Authentication required");
    if (ctx.userRole === "admin") return;
    if (row.created_by !== ctx.userId || !(await authorizeTaskAccess(pool, sessionTaskSeed(row), ctx, "edit"))) {
      throw new ForbiddenError("Only the task owner can manage file sharing");
    }
  }

  async function assertReadableFile(sessionId: string, relPath: string, ctx: AuthContext): Promise<ReadableFileAccess> {
    const sessionRow = await loadSessionAccess(sessionId);
    const safePath = sanitizeRel(sessionRow.cwd_path, relPath);
    requirePlatformPathAccess("read", safePath, safePath, sessionRow.chat_context_slug);
    const { visibility, manifestExcludedFromPublic } = await resolveFileVisibility(sessionId, sessionRow, safePath);
    if (!(await canReadSharedFile(sessionRow, ctx, visibility))) {
      if (manifestExcludedFromPublic) throw new NotFoundError("File", safePath);
      if (!ctx.userId) throw new UnauthorizedError("Authentication required");
      throw new ForbiddenError("You do not have access to this file");
    }
    return { session: sessionRow, safePath, visibility };
  }

  async function assertCanonicalReadAccess(
    sessionId: string,
    access: ReadableFileAccess,
    target: string,
    ctx: AuthContext,
  ): Promise<ReadableFileAccess> {
    const canonicalPath = relative(await realpath(access.session.cwd_path), target);
    if (canonicalPath === access.safePath) return access;
    return assertReadableFile(sessionId, canonicalPath, ctx);
  }

  /**
   * The project of a session working on its project's Drive: its Files rows are
   * the read copy, the host folder is stale. A legacy private-tree chat of that
   * project keeps its own folder and never reaches the project's files.
   */
  async function driveProjectOf(session: { project_id: string | null; cwd_path: string }): Promise<string | null> {
    return (await sessionTreeIsOnDrive(session.project_id, session.cwd_path)) ? session.project_id : null;
  }

  async function assertExistingFile(session: SessionAccessRow, relPath: string): Promise<string> {
    const safe = sanitizeRel(session.cwd_path, relPath);
    requirePlatformPathAccess("read", safe, safe, session.chat_context_slug);
    const driveProjectId = await driveProjectOf(session);
    if (driveProjectId) {
      const file = await findDriveProjectFile(pool, driveProjectId, safe);
      if (typeof file === "string") throw new NotFoundError("File", safe);
      return safe;
    }
    const abs = resolve(session.cwd_path, safe);
    const target = await realPathInside(session.cwd_path, abs).catch((err: unknown) => {
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
        throw new NotFoundError("File", safe);
      }
      throw err;
    });
    await requireResolvedPlatformPathAccess("read", session.cwd_path, safe, target, session.chat_context_slug);
    const s = await stat(target).catch((err: unknown) => {
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
        throw new NotFoundError("File", safe);
      }
      throw err;
    });
    if (!s.isFile()) throw new NotFoundError("File", safe);
    requireSingleLinkFile(s);
    return safe;
  }

  // Owner, then file, then the value: the order PATCH .../file-shares has always reported errors in.
  async function setFileVisibility(
    sessionId: string,
    relPath: string,
    rawVisibility: unknown,
    ctx: AuthContext,
  ): Promise<{ path: string; visibility: AgentSessionFileVisibility }> {
    const session = await loadSessionAccess(sessionId);
    await requireFileShareManager(session, ctx);
    const safe = await assertExistingFile(session, relPath);
    const visibility = validateFileVisibility(rawVisibility);
    await pool.query(
      `INSERT INTO agent_session_file_shares (session_id, path, visibility, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, path)
       DO UPDATE SET visibility = EXCLUDED.visibility`,
      [sessionId, safe, visibility, ctx.userId],
    );
    if (visibility === "public") scheduleScreenshot(sessionId, safe);
    return { path: safe, visibility };
  }

  /**
   * Build the 404 for a workspace-file miss and record the one observability
   * event this path never had.
   *
   * The read route is the only place that knows WHICH of the miss states
   * happened, and the reason dies at the response boundary unless it is logged
   * here: `withErrorHandler` sees a 404 and logs the generic
   * "Unhandled request error" with no reason field. `path` is the caller's own
   * authorized request input, already logged by sibling warns in this route.
   */
  function workspaceFileMiss(
    session: SessionAccessRow,
    safe: string,
    reason: AgentCwdMissReason,
  ): WorkspaceFileMissError {
    log.warn("workspace file read miss", {
      project_id: session.project_id,
      task_id: session.task_id,
      path: safe,
      reason,
    });
    return new WorkspaceFileMissError(safe, reason);
  }

  /**
   * Durable fallback for a preview read: the agent workspace `cwd_path` is
   * ephemeral (torn down / re-provisioned between sessions), so a file that was
   * synced to `project_files` can be missing from disk while still existing in
   * durable storage. When the on-disk read misses, serve the durable copy keyed
   * by the same project-relative path. Caller has already passed the visibility
   * gate, so the durable copy is equally authorized.
   *
   * On a miss it returns the REASON rather than a bare null: all five miss
   * states used to collapse into one indistinguishable 404, so neither the user
   * ("file not found" for a workspace that was simply torn down) nor production
   * (no telemetry at all on this path) could tell them apart. The caller turns
   * the reason into a `WorkspaceFileMissError` and one structured warn.
   */
  async function streamDurableFallback(
    session: SessionAccessRow,
    safe: string,
    req: Request,
    disposition?: "attachment",
  ): Promise<Response | AgentCwdMissReason> {
    const row = await findDurableFallbackRow(session, safe);
    if (typeof row === "string") return row;
    return streamStoredFile(row.storage_path, row.mime_type, safe, req, disposition);
  }

  /** The durable copy a read of a missing workspace file falls back to, or why there is none. */
  async function findDurableFallbackRow(
    session: SessionAccessRow,
    safe: string,
    db: Pick<PgPool, "query"> = pool,
  ): Promise<{ storage_path: string; mime_type: string | null } | AgentCwdMissReason> {
    if (!session.project_id) return AGENT_CWD_MISS_REASONS.sessionHasNoProject;
    // source_path is the canonical project-relative identity written by
    // workspace sync. Folder/name columns mirror that hierarchy, while
    // task/session metadata records only the most recent writer in the shared
    // workspace and therefore cannot authorize reads. Project access and file
    // visibility have already been checked by the caller. Multiple matching
    // durable rows are legacy/invalid state and fail closed.
    const rows = (
      await db.query<{ storage_path: string | null; mime_type: string | null; metadata: unknown }>(
        `SELECT storage_path, mime_type, metadata
           FROM project_files
          WHERE project_id = $1
            AND deleted_at IS NULL
            AND metadata ->> 'source_path' = $2
          LIMIT 2`,
        [session.project_id, safe],
      )
    ).rows;
    if (rows.length === 0) {
      // Only a workspace that is really gone may be called closed; a live one
      // simply has no file at this path.
      const workspaceLive = await stat(session.cwd_path).then(
        (s) => s.isDirectory(),
        () => false,
      );
      return workspaceLive
        ? AGENT_CWD_MISS_REASONS.notInProjectFiles
        : AGENT_CWD_MISS_REASONS.workspaceGoneNoDurableCopy;
    }
    if (rows.length > 1) return AGENT_CWD_MISS_REASONS.durableCopyAmbiguous;
    const row = rows[0];
    if (!row?.storage_path || !hasTrustedWorkspaceDurableReadProvenance(row.metadata)) {
      return AGENT_CWD_MISS_REASONS.durableCopyNotReadable;
    }
    return { storage_path: row.storage_path, mime_type: row.mime_type };
  }

  /**
   * The durable copy's bytes a read of a missing workspace file served, or null
   * when there is none; read on `db`, a conditional save's own transaction,
   * under its save lock.
   */
  async function readDurableFallbackBytes(
    session: SessionAccessRow,
    safe: string,
    db: Pick<PgPool, "query">,
  ): Promise<Buffer | null> {
    const row = await findDurableFallbackRow(session, safe, db);
    if (typeof row === "string") return null;
    return readStoredBytes(storage, row.storage_path, MAX_PUT_BYTES);
  }

  /**
   * A session on a project VM: serve the live Files row at `safe`, never the stale
   * host copy. A file Files has not mirrored yet (the agent just made it) is read
   * straight off the Drive while the VM is awake.
   */
  async function streamDriveProjectFile(
    session: SessionAccessRow,
    projectId: string,
    safe: string,
    req: Request,
    disposition?: "attachment",
  ): Promise<Response> {
    const file = await findDriveProjectFile(pool, projectId, safe);
    let response =
      typeof file === "string" ? file : await streamStoredFile(file.storagePath, file.mimeType, safe, req, disposition);
    if (response === AGENT_CWD_MISS_REASONS.notInProjectFiles) {
      const read = await readDriveFileIfAwake(projectId, safe, PROJECT_DRIVE_INLINE_READ_MAX_BYTES);
      if (read) {
        const bytes = new Uint8Array(read);
        response = await sizedFileResponse(
          bytes.length,
          async (range) => (range ? bytes.subarray(range.start, range.end + 1) : bytes),
          detectMime(safe),
          safe,
          req,
          disposition,
        );
      }
    }
    if (typeof response === "string") throw workspaceFileMiss(session, safe, response);
    return response;
  }

  async function streamStoredFile(
    storagePath: string,
    mimeType: string | null,
    safe: string,
    req: Request,
    disposition?: "attachment",
  ): Promise<Response | AgentCwdMissReason> {
    // Size comes from the storage blob, not project_files.size_bytes: if the
    // row outlived its blob (deleted / GC'd), head() is null and we report that
    // exact state instead of letting getStream throw uncaught.
    const head = await storage.head(storagePath).catch(() => null);
    if (!head || Number.isNaN(head.size)) return AGENT_CWD_MISS_REASONS.durableBlobMissing;
    return sizedFileResponse(
      head.size,
      (range) => storage.getStream(storagePath, range),
      mimeType || detectMime(safe),
      safe,
      req,
      disposition,
    );
  }

  async function sizedFileResponse(
    size: number,
    body: (range?: { start: number; end: number }) => Promise<ReadableStream | Uint8Array<ArrayBuffer>>,
    contentType: string,
    safe: string,
    req: Request,
    disposition?: "attachment",
  ): Promise<Response> {
    if (disposition === "attachment") {
      if (size <= 0) throw new ValidationError("download target must be non-empty", { path: safe });
      const downloadType = detectMime(safe);
      return new Response(await body(), {
        status: 200,
        headers: {
          "Content-Type": downloadType,
          "Content-Length": String(size),
          ...sandboxedResponseHeaders(downloadType, req),
          "Content-Disposition": contentDisposition(safe),
          "Cache-Control": "no-store",
        },
      });
    }

    const rangeHeader = req.headers.get("Range");
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, size);
      if (!range) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      return new Response(await body(range), {
        status: 206,
        headers: {
          "Content-Type": contentType,
          "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
          "Content-Length": String(range.end - range.start + 1),
          "Accept-Ranges": "bytes",
          ...sandboxedResponseHeaders(contentType, req),
          "Cache-Control": "no-store",
        },
      });
    }

    return new Response(await body(), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(size),
        "Accept-Ranges": "bytes",
        ...sandboxedResponseHeaders(contentType, req),
        "Cache-Control": "no-store",
      },
    });
  }

  async function durableWriteResponse(
    taskId: string,
    sessionId: string,
    safe: string,
    committed: WorkspaceFileSyncCommit,
    savedSize: number,
    savedMtimeMs: number,
  ): Promise<Response> {
    const readyEvent = buildProjectFileReadyEvent({ taskId, sessionId, paths: [committed.path] });
    if (readyEvent && writeDeps.projectEvents) {
      try {
        await writeDeps.projectEvents.publish(committed.projectId, readyEvent);
      } catch (error) {
        log.warn("session file ready publish failed", {
          project_id: committed.projectId,
          task_id: taskId,
          session_id: sessionId,
          path: committed.path,
          error: String(error),
        });
      }
    }
    return jsonResponse({
      ok: true,
      path: safe,
      size: savedSize,
      mtime_ms: savedMtimeMs,
      persistence: AGENT_CWD_WRITE_PERSISTENCE.durable,
      durable_file_id: committed.fileId,
      durable_version_id: committed.versionId,
      durable_version_number: committed.versionNumber,
    });
  }

  return {
    /**
     * Authorize a read of one shared file (the same visibility gate used by
     * GET .../files/<rel>): public files are readable by anyone, otherwise the
     * caller must own the task / share a team / be admin. Exposed so the guest
     * comments route can reuse one source of truth for "is this file public?".
     * Throws Unauthorized/Forbidden when not allowed.
     */
    assertReadableFile(sessionId: string, relPath: string, ctx: AuthContext): Promise<ReadableFileAccess> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      return assertReadableFile(sessionId, relPath, ctx);
    },

    /** GET /agent/sessions/:id/files — list tree. */
    async list(_req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      if (!ctx.userId) throw new UnauthorizedError("Authentication required");
      await requireAgentSessionViewer(pool, sessionId, ctx);
      const access = await loadSessionAccess(sessionId);
      const session = await store.getById(sessionId);
      if (!session) throw new NotFoundError("Session", sessionId);
      const driveProjectId = await driveProjectOf(access);
      const tree = driveProjectId
        ? await listDriveProjectFiles(pool, driveProjectId)
        : await listWorkspaceFiles(session.cwd_path);
      const visibleTree: typeof tree = [];
      for (const file of tree) {
        if (
          agentCwdPlatformPathDecision({
            operation: "list",
            requestedPath: file.path,
            resolvedPath: file.path,
            ownChatContextSlug: access.chat_context_slug,
          }) === "allow" &&
          (driveProjectId !== null || (await isSingleLinkWorkspaceFile(session.cwd_path, file.path)))
        ) {
          visibleTree.push(file);
        }
      }
      if (ctx.userRole === "admin" || access.created_by === ctx.userId) return jsonResponse({ tree: visibleTree });
      const privatePaths = new Set(
        (await loadFileShares(sessionId)).filter((share) => share.visibility === "private").map((share) => share.path),
      );
      return jsonResponse({ tree: visibleTree.filter((file) => !privatePaths.has(file.path)) });
    },

    /** GET /agent/sessions/:id/files/<rel> — read one file. Streams binary. */
    async read(req: Request, sessionId: string, relPath: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      // Opened as a page, a shared page lands on the Studio share page, which
      // frames it; the share page runs its own access check on that fetch.
      if (isTopLevelDocumentRequest(req) && SHARE_PAGE_DOCUMENT_TYPES.has(detectMime(relPath))) {
        return new Response(null, {
          status: 302,
          headers: { Location: publicAgentPreviewPath(sessionId, relPath), Vary: FETCH_DEST_HEADER },
        });
      }
      const access = await assertReadableFile(sessionId, relPath, ctx);
      const { session, safePath: safe } = access;
      const driveProjectId = await driveProjectOf(session);
      if (driveProjectId) return streamDriveProjectFile(session, driveProjectId, safe, req);
      const abs = resolve(session.cwd_path, safe);
      try {
        const target = await realPathInside(session.cwd_path, abs);
        const canonicalAccess = await assertCanonicalReadAccess(sessionId, access, target, ctx);
        const { fd, size } = await openValidatedReadableFile(
          session.cwd_path,
          canonicalAccess.safePath,
          canonicalAccess,
          safe,
          openReadableFileAt,
        );

        const contentType = detectMime(canonicalAccess.safePath);
        const rangeHeader = req.headers.get("Range");
        if (rangeHeader) {
          const range = parseByteRange(rangeHeader, size);
          if (!range) {
            closeSync(fd);
            return new Response(null, {
              status: 416,
              headers: { "Content-Range": `bytes */${size}` },
            });
          }
          const stream = streamOpenedFile(fd, range);
          return new Response(stream, {
            status: 206,
            headers: {
              "Content-Type": contentType,
              "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
              "Content-Length": String(range.end - range.start + 1),
              "Accept-Ranges": "bytes",
              ...sandboxedResponseHeaders(contentType, req),
              "Cache-Control": "no-store",
            },
          });
        }

        const stream = streamOpenedFile(fd);
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(size),
            "Accept-Ranges": "bytes",
            ...sandboxedResponseHeaders(contentType, req),
            "Cache-Control": "no-store",
          },
        });
      } catch (err: unknown) {
        if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
          const fallback = await streamDurableFallback(session, safe, req);
          if (typeof fallback !== "string") return fallback;
          throw workspaceFileMiss(session, safe, fallback);
        }
        throw err;
      }
    },

    /** GET /agent/sessions/:id/files/<rel>/download — binary attachment download. */
    async download(req: Request, sessionId: string, relPath: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      const access = await assertReadableFile(sessionId, relPath, ctx);
      const { session, safePath: safe } = access;
      const driveProjectId = await driveProjectOf(session);
      if (driveProjectId) return streamDriveProjectFile(session, driveProjectId, safe, req, "attachment");
      const abs = resolve(session.cwd_path, safe);
      try {
        const target = await realPathInside(session.cwd_path, abs);
        const canonicalAccess = await assertCanonicalReadAccess(sessionId, access, target, ctx);
        const opened = await openValidatedReadableFile(
          session.cwd_path,
          canonicalAccess.safePath,
          canonicalAccess,
          safe,
          openReadableFileAt,
        );
        if (opened.size <= 0) {
          closeSync(opened.fd);
          throw new ValidationError("download target must be non-empty", { path: safe });
        }

        const stream = streamOpenedFile(opened.fd);
        const contentType = detectMime(canonicalAccess.safePath);
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(opened.size),
            ...sandboxedResponseHeaders(contentType, req),
            "Content-Disposition": contentDisposition(canonicalAccess.safePath),
            "Cache-Control": "no-store",
          },
        });
      } catch (err: unknown) {
        // As in read: a file the workspace no longer holds is saved from the durable copy the preview shows.
        if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
          const fallback = await streamDurableFallback(session, safe, req, "attachment");
          if (typeof fallback !== "string") return fallback;
          throw new NotFoundError("File", safe);
        }
        throw err;
      }
    },

    /** GET /agent/sessions/:id/file-shares/<rel> — read one file's visibility. */
    async getShare(_req: Request, sessionId: string, relPath: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      const { session, safePath, visibility } = await assertReadableFile(sessionId, relPath, ctx);
      const existingPath = await assertExistingFile(session, safePath);
      return jsonResponse({ path: existingPath, visibility });
    },

    /** PATCH /agent/sessions/:id/file-shares/<rel> — set private/team/public visibility. */
    async updateShare(req: Request, sessionId: string, relPath: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      return jsonResponse(await setFileVisibility(sessionId, relPath, body.visibility, ctx));
    },

    /**
     * The owner-only gate of PATCH .../file-shares, without changing anything:
     * a Trends submission of a chat's page is allowed to its owner only.
     */
    async assertFileShareManager(sessionId: string, ctx: AuthContext): Promise<void> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      await requireFileShareManager(await loadSessionAccess(sessionId), ctx);
    },

    /** PUT /agent/sessions/:id/files/<rel> — write one file. */
    async write(req: Request, sessionId: string, relPath: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      const ifMatch = parseWriteIfMatch(req);
      await requireAgentSessionEditor(pool, sessionId, ctx);
      const body = Buffer.from(await req.arrayBuffer());
      if (body.byteLength > MAX_PUT_BYTES) {
        throw new ValidationError(`payload too large (max ${MAX_PUT_BYTES} bytes)`);
      }
      // A project on its project VM edits its Drive (the one tree) and Files, never
      // the stale host folder. Opened before the transaction: its bootstrap or wake
      // must never wait on this transaction's row locks.
      const access = await loadSessionAccess(sessionId);
      const requested = sanitizeRel(access.cwd_path, relPath);
      const driveProjectId =
        requirePlatformPathAccess("write", requested, requested, access.chat_context_slug) === "allow"
          ? await driveProjectOf(access)
          : null;
      await using filesWrite = driveProjectId ? await openFilesWrite(driveProjectId) : null;
      // The bytes move into a hidden Drive temp before the row locks below, so a
      // slow Drive holds no lock this chat's next turn waits on; only the rename
      // that makes them visible runs under them.
      let staged: string | null = null;
      if (filesWrite?.drive) {
        // The Files sync below keys the same team and refuses a task without one.
        if (!access.team_id) throw new Error(`Task ${access.task_id} is not backed by a project`);
        staged = await filesWrite.drive.stageBytes({ path: requested, bytes: body, teamId: access.team_id, storage });
      }
      const client = await pool.connect();
      let transactionClosed = false;
      let workspaceRootHandle: FileHandle | null = null;
      let writeParentFd: number | null = null;
      try {
        await client.query("BEGIN");
        const resolved = await client.query<{ task_id: string }>(
          `SELECT task_id
             FROM agent_sessions
            WHERE id = $1`,
          [sessionId],
        );
        const taskId = resolved.rows[0]?.task_id;
        if (!taskId) throw new NotFoundError("Session", sessionId);
        const lockedTask = await client.query<{ id: string }>(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [
          taskId,
        ]);
        if (!lockedTask.rows[0]) throw new NotFoundError("Task", taskId);
        const locked = await client.query<LockedWritableSessionRow>(
          `SELECT s.id, s.task_id, s.cwd_path, s.status,
                  c.slug AS chat_context_slug
             FROM agent_sessions s
             LEFT JOIN task_chat_contexts c ON c.task_id = s.task_id
            WHERE s.task_id = $1
            ORDER BY s.id
            FOR UPDATE OF s`,
          [taskId],
        );
        const session = locked.rows.find((row) => row.id === sessionId);
        if (!session) throw new NotFoundError("Session", sessionId);
        const inFlightWorkspaceSession = locked.rows.find(
          (row) => row.cwd_path === session.cwd_path && ACTIVE_SESSION_FILE_EDIT_STATUSES.has(row.status),
        );
        if (inFlightWorkspaceSession) {
          throw new WorkerError(
            "Wait for the agent turn to finish before editing this file",
            SESSION_FILE_EDIT_IN_PROGRESS,
            409,
          );
        }

        const safe = sanitizeRel(session.cwd_path, relPath);
        const pathDecision = requirePlatformPathAccess("write", safe, safe, session.chat_context_slug);
        if (access.project_id && pathDecision === "allow") {
          await lockSessionFileForSave(client, access.project_id, safe);
        }
        if (filesWrite && pathDecision === "allow") {
          const placement: DrivePlacement =
            ifMatch !== null && driveProjectId
              ? await checkDriveProjectSave(client, storage, {
                  projectId: driveProjectId,
                  path: safe,
                  ifMatch,
                  maxBytes: MAX_PUT_BYTES,
                  drive: filesWrite.drive?.lease ?? null,
                })
              : { kind: "replace" };
          const committed = await (writeDeps.syncWorkspaceFile ?? syncWorkspaceFileToProjectFiles)(pool, {
            taskId: session.task_id,
            sessionId,
            path: safe,
            sourceKind: "user_edit",
            bytes: body,
            storage,
            client,
          });
          // The store write keeps Files' version history.
          if (filesWrite.drive && staged) {
            const temp = staged;
            staged = null;
            await placeSessionFileOnDrive(filesWrite.drive, { temp, path: safe, placement });
          }
          await client.query("COMMIT");
          transactionClosed = true;
          return durableWriteResponse(session.task_id, sessionId, safe, committed, body.byteLength, Date.now());
        }
        const abs = resolve(session.cwd_path, safe);
        workspaceRootHandle = await open(session.cwd_path, DIRECTORY_OPEN_FLAGS);
        const prospectiveTarget = await prospectiveRealPathInside(session.cwd_path, abs);
        await requireResolvedPlatformPathAccess(
          "write",
          session.cwd_path,
          safe,
          prospectiveTarget,
          session.chat_context_slug,
        );
        const relativeParent = dirname(safe);
        writeParentFd = openDirectoryPathAt(workspaceRootHandle.fd, relativeParent === "." ? null : relativeParent);
        const parent = await realPathInside(session.cwd_path, dirname(abs));
        const target = resolve(parent, basename(abs));
        const existingTarget = await realPathInside(session.cwd_path, target).catch((err: unknown) => {
          if (isFsError(err, "ENOENT")) return null;
          throw err;
        });
        await requireResolvedPlatformPathAccess(
          "write",
          session.cwd_path,
          safe,
          existingTarget ?? target,
          session.chat_context_slug,
        );
        const fileName = basename(safe);
        const originalRead = readFileAtBoundedResult(writeParentFd, fileName, Number.MAX_SAFE_INTEGER);
        if (originalRead.kind === "untrusted") {
          throw new ForbiddenError("Unsafe workspace files are not writable through this route");
        }
        const original = originalRead.kind === "data" ? originalRead.data : null;
        // A reader of a file missing from the host got its durable copy instead.
        if (ifMatch !== null) {
          assertWritePrecondition(ifMatch, original ?? (await readDurableFallbackBytes(access, safe, client)));
        }
        // A conditional save never supersedes a newer Files save its caller never saw.
        const filesCopy =
          ifMatch !== null && access.project_id && pathDecision === "allow"
            ? await filesCopyOfRead(client, storage, {
                projectId: access.project_id,
                path: safe,
                ifMatch,
                maxBytes: MAX_PUT_BYTES,
              })
            : null;
        const syncToFiles = pathDecision === "allow" && filesCopy !== "newer";
        const writeWorkspaceFileAt = writeDeps.writeWorkspaceFileAt ?? writeFileInDirectoryAt;
        const removeWorkspaceFileAt = writeDeps.removeWorkspaceFileAt ?? replaceFileInDirectoryIfBound;
        const syncWorkspaceFile = writeDeps.syncWorkspaceFile ?? syncWorkspaceFileToProjectFiles;
        let candidateWriteStarted = false;
        let syncStarted = false;
        let commitStarted = false;
        let committed: WorkspaceFileSyncCommit | null = null;
        let candidateIdentity: DirectoryBoundRegularFileStat | null = null;
        let savedSize = 0;
        let savedMtimeMs = 0;
        try {
          // A conditional save lands only over what it read, never over a file
          // another chat's agent wrote since.
          const saved =
            ifMatch === null
              ? await writeWorkspaceFileAt(writeParentFd, fileName, body)
              : writeHostFileIfUnchanged(
                  writeParentFd,
                  fileName,
                  originalRead.kind === "data" ? { identity: originalRead.identity, data: originalRead.data } : null,
                  body,
                  filesCopy === "held",
                );
          candidateWriteStarted = true;
          candidateIdentity = saved;
          savedSize = saved.size;
          savedMtimeMs = saved.mtimeMs;
          if (syncToFiles) {
            syncStarted = true;
            committed = await syncWorkspaceFile(pool, {
              taskId: session.task_id,
              sessionId,
              path: safe,
              sourceKind: "user_edit",
              bytes: body,
              storage,
              client,
            });
          }
          commitStarted = true;
          await client.query("COMMIT");
          transactionClosed = true;
        } catch (error) {
          if (commitStarted) {
            log.error("session file commit outcome unknown", {
              session_id: sessionId,
              path: safe,
              commit_error: String(error),
            });
            throw new WorkerError(
              "The file changed in the workspace, but the durable save outcome is unknown",
              SESSION_FILE_PARTIAL_COMMIT,
              500,
            );
          }
          if (candidateWriteStarted && candidateIdentity) {
            try {
              await restoreWorkspaceFileAt(
                writeParentFd,
                fileName,
                original,
                candidateIdentity,
                body,
                removeWorkspaceFileAt,
              );
            } catch (restoreError) {
              log.error("session file rollback failed", {
                session_id: sessionId,
                path: safe,
                save_error: String(error),
                rollback_error: String(restoreError),
              });
              throw new WorkerError(
                "The file changed in the workspace, but durable save and rollback both failed",
                SESSION_FILE_PARTIAL_COMMIT,
                500,
              );
            }
          }
          if (syncStarted) {
            throw new WorkerError(
              "The durable project file could not be updated; the workspace file was restored",
              SESSION_FILE_SYNC_FAILED,
              500,
            );
          }
          throw error;
        }
        if (!committed) {
          return jsonResponse({
            ok: true,
            path: safe,
            size: savedSize,
            mtime_ms: savedMtimeMs,
            persistence: AGENT_CWD_WRITE_PERSISTENCE.workspaceOnly,
          });
        }
        return durableWriteResponse(session.task_id, sessionId, safe, committed, savedSize, savedMtimeMs);
      } catch (error) {
        if (!transactionClosed) {
          await client.query("ROLLBACK").catch(() => undefined);
          transactionClosed = true;
        }
        throw error;
      } finally {
        try {
          if (writeParentFd !== null) closeSync(writeParentFd);
        } finally {
          try {
            await workspaceRootHandle?.close();
          } finally {
            client.release();
            if (filesWrite?.drive && staged) await filesWrite.drive.lease.remove(staged).catch(() => undefined);
          }
        }
      }
    },
  };
}

function isFsError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code);
}

async function restoreWorkspaceFileAt(
  parentFd: number,
  fileName: string,
  original: Buffer | null,
  candidate: DirectoryBoundRegularFileStat,
  candidateBytes: Buffer,
  removeWorkspaceFileAt: (
    parentFd: number,
    fileName: string,
    expected: DirectoryBoundRegularFileStat,
    expectedBytes: Buffer,
    replacement: Buffer | null,
  ) => boolean | Promise<boolean>,
): Promise<void> {
  await removeWorkspaceFileAt(parentFd, fileName, candidate, candidateBytes, original);
}

function validateFileVisibility(raw: unknown): AgentSessionFileVisibility {
  if (typeof raw !== "string" || !FILE_VISIBILITIES.has(raw as AgentSessionFileVisibility)) {
    throw new ValidationError("visibility must be one of: private, team, public");
  }
  return raw as AgentSessionFileVisibility;
}

type SharedIndexCoverage = "covered" | "none";

function sharedIndexCoverage(requestPath: string, sharedPath: string): SharedIndexCoverage {
  if (requestPath === sharedPath) return "covered";
  if (sharedPath === "index.html") return isPublicIndexAssetPath(requestPath) ? "covered" : "none";
  if (!sharedPath.endsWith("/index.html")) return "none";
  return requestPath.startsWith(sharedPath.slice(0, -"index.html".length)) && isPublicIndexAssetPath(requestPath)
    ? "covered"
    : "none";
}

async function hasNestedArtifactBundleBoundary(
  requestPath: string,
  sharedBundleRoot: string,
  inspectBoundary: (bundleRoot: string) => Promise<ArtifactBundleBoundary | null>,
): Promise<boolean> {
  const parent = posix.dirname(requestPath);
  const parentSegments = parent === "." ? [] : parent.split("/");
  const sharedDepth = sharedBundleRoot ? sharedBundleRoot.split("/").length : 0;
  const deepestRecognizedBoundary = Math.min(parentSegments.length, MAX_ARTIFACT_BUNDLE_DEPTH);
  for (let depth = sharedDepth + 1; depth <= deepestRecognizedBoundary; depth += 1) {
    if (await inspectBoundary(parentSegments.slice(0, depth).join("/"))) return true;
  }
  return false;
}

function presentationBundleRootFromSlideIndex(path: string): string | null {
  const match = /^(?:(.+)\/)?slides\/slide-\d+\/index\.html$/i.exec(path);
  return match ? (match[1] ?? "") : null;
}

function isPresentationSlideIndexPath(path: string): boolean {
  return /^slides\/slide-\d+\/index\.html$/i.test(path);
}

function isPublicPresentationDeckPath(path: string, bundleRoot: string): boolean {
  const bundlePrefix = bundleRoot ? `${bundleRoot}/` : "";
  if (!path.startsWith(bundlePrefix)) return false;
  const bundleRelativePath = path.slice(bundlePrefix.length);
  return (
    isPresentationSlideIndexPath(bundleRelativePath) ||
    bundleRelativePath === "deck-tokens.css" ||
    isPublicPresentationDeckAssetPath(bundleRelativePath)
  );
}

function presentationSlideIndexPath(path: string, bundleRoot: string): string | null {
  const bundlePrefix = bundleRoot ? `${bundleRoot}/` : "";
  if (!path.startsWith(bundlePrefix)) return null;
  const match = /^slides\/(slide-\d+)(?:\/|$)/i.exec(path.slice(bundlePrefix.length));
  return match?.[1] ? `slides/${match[1]}/index.html` : null;
}

function decodeRelPath(encoded: string): string {
  try {
    return encoded
      .split("/")
      .filter((segment) => segment.length > 0)
      .map(decodeURIComponent)
      .join("/");
  } catch {
    throw new ValidationError("path must be URL-encoded correctly", { path: "invalid percent-encoding" });
  }
}

function parseByteRange(rangeHeader: string, size: number): { start: number; end: number } | null {
  const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
  if (!m || !Number.isSafeInteger(size) || size < 0) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : size - 1;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= size) {
    return null;
  }
  return { start, end };
}

function contentDisposition(path: string): string {
  const filename = basename(path).replace(/["\\]/g, "_") || "download";
  return `attachment; filename="${filename}"`;
}

/** Parse `/agent/sessions/:id/files/...` URLs to (sessionId, relPath). */
export function parseAgentCwdPath(pathname: string): { sessionId: string; relPath: string | null } | null {
  const m = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/files(?:\/(.+))?$/i);
  if (!m) return null;
  return { sessionId: m[1] ?? "", relPath: m[2] ? decodeRelPath(m[2]) : null };
}

/** Parse `/agent/sessions/:id/files/.../download` URLs to (sessionId, relPath). */
export function parseAgentCwdDownloadPath(pathname: string): { sessionId: string; relPath: string } | null {
  const m = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/files\/(.+)\/download$/i);
  if (!m?.[2]) return null;
  return { sessionId: m[1] ?? "", relPath: decodeRelPath(m[2]) };
}

/** Parse `/agent/sessions/:id/file-shares/...` URLs to (sessionId, relPath). */
export function parseAgentFileSharePath(pathname: string): { sessionId: string; relPath: string } | null {
  const m = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/file-shares\/(.+)$/i);
  if (!m?.[2]) return null;
  return { sessionId: m[1] ?? "", relPath: decodeRelPath(m[2]) };
}
