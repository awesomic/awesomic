import { constants as fsConstants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { resolveTurnActor } from "@/agent/turn-author-actor.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  DEFAULT_FILES_LIMIT,
  DEFAULT_PROJECTS_LIMIT,
  MAX_FILES_LIMIT,
  MAX_PROJECTS_LIMIT,
} from "@/project-files/agent-project-file-sync-tool-schemas.ts";
import { FOLDER_PATHS_CTE, RESOLVED_PATH_SQL, resolveProjectFilePaths } from "@/project-files/project-file-path.ts";
import {
  accessRoleAllows,
  authorizeProjectForActor,
  type ProjectAccessRole,
  resolveProjectAccess,
} from "@/projects/collaboration.ts";
import { refuseExternalTalentDelete } from "@/projects/external-talent-access.ts";
import { ForbiddenError } from "@/shared/errors.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";

export type ProjectFileCopyConflictStrategy = "rename" | "overwrite" | "skip";

export interface ProjectFileSyncScope {
  sessionId: string | null;
  taskId: string;
  teamId: string;
  projectId: string | null;
  actorUserId: string;
  actorUserRole: AuthContext["userRole"];
  actorTeamRole: AuthContext["teamRole"];
  /** Durable host cwd is used only to select the corresponding sandbox root.
   * The host never treats a path supplied by the sandbox as this authority. */
  claimedCwdPath?: string;
}

export interface ProjectFileSyncProject {
  id: string;
  name: string;
  slug: string | null;
  kind: string | null;
  role: ProjectAccessRole;
  currentProject: boolean;
  fileCount: number;
  updatedAt: string | null;
}

export interface ProjectFileSyncFile {
  id: string;
  projectId: string;
  kind: string;
  name: string;
  /** Full project-relative path, resolved via project-file-path.ts (folder chain or metadata.source_path). */
  path: string;
  mimeType: string | null;
  sizeBytes: number | null;
  purpose: string | null;
  labels: string[];
  updatedAt: string | null;
}

export interface PreparedProjectFileCopy {
  fileId: string;
  sourceProjectId: string;
  sourceProjectName: string;
  sourceName: string;
  suggestedPath: string;
  mimeType: string;
  sizeBytes: number;
  content: Uint8Array;
}

export interface WrittenProjectFileCopy {
  fileId: string;
  sourceName: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
}

export interface SkippedProjectFileCopy {
  fileId: string;
  name?: string;
  reason: string;
}

export interface CopyProjectFilesResult {
  files: PreparedProjectFileCopy[];
  skipped: SkippedProjectFileCopy[];
}

export interface WriteProjectFileCopiesResult {
  written: WrittenProjectFileCopy[];
  skipped: SkippedProjectFileCopy[];
}

interface ScopeRow {
  session_id: string;
  task_id: string;
  team_id: string | null;
  project_id: string | null;
  cwd_path: string | null;
}

interface CandidateProjectRow {
  id: string;
  name: string;
  slug: string | null;
  kind: string | null;
  file_count: string | number | null;
  updated_at: string | Date | null;
}

interface SourceProjectRow {
  id: string;
  name: string;
}

interface FileRow {
  id: string;
  project_id: string;
  kind: string;
  name: string;
  parent_folder_id: string | null;
  mime_type: string | null;
  size_bytes: string | number | null;
  storage_path: string | null;
  external_url: string | null;
  purpose: string | null;
  labels: unknown;
  metadata: unknown;
  updated_at: string | Date | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_COPY_FILES = 20;
const MAX_COPY_FILE_BYTES = 25 * 1024 * 1024;
const MAX_COPY_TOTAL_BYTES = 60 * 1024 * 1024;
const SECRET_RE =
  /(^|\/)((.*-)?\.env(\..*)?|.*\.env|\.npmrc|\.pypirc|id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials?\.(json|ya?ml|txt)|secrets?\.(json|ya?ml|txt)|.*\.(pem|key|p12|pfx|crt|cer))$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** The chat, session, and project a turn runs in, without any acting person. */
export interface AgentTaskScope {
  sessionId: string;
  taskId: string;
  teamId: string;
  projectId: string | null;
  /** Durable host cwd is used only to select the corresponding sandbox root. */
  claimedCwdPath?: string;
}

/**
 * The session's chat, team, project, and claimed cwd. It names no person, so it
 * authorizes nothing by itself; `loadProjectFileSyncScope` adds the turn's actor.
 */
export async function loadAgentTaskScope(
  pool: PgPool,
  input: { sessionId: string; taskId?: string | null },
): Promise<AgentTaskScope> {
  if (!isUuid(input.sessionId)) throw new Error("session_id must be a UUID");
  if (input.taskId != null && !isUuid(input.taskId)) throw new Error("task_id must be a UUID");
  const result = await pool.query<ScopeRow>(
    `SELECT s.id::text AS session_id,
            t.id::text AS task_id,
            t.team_id::text,
            t.project_id::text,
            s.cwd_path
       FROM tasks t
       JOIN agent_sessions s ON s.task_id = t.id
      WHERE s.id = $1 AND ($2::uuid IS NULL OR t.id = $2::uuid)`,
    [input.sessionId, input.taskId ?? null],
  );
  const row = result.rows[0];
  if (!row) throw new Error("agent project-file sync scope not found");
  if (!row.team_id) throw new Error("project-file sync requires a team-scoped task");
  return {
    sessionId: row.session_id,
    taskId: row.task_id,
    teamId: row.team_id,
    projectId: row.project_id,
    ...(row.cwd_path ? { claimedCwdPath: row.cwd_path } : {}),
  };
}

/**
 * The project-file tools' scope for one turn. The actor is the person who sent
 * the turn's message (`resolveTurnActor`), not the chat's creator, so a
 * teammate's turn in someone else's chat reaches only the teammate's projects.
 */
export async function loadProjectFileSyncScope(
  pool: PgPool,
  input: { sessionId: string; messageId: string; taskId?: string | null },
): Promise<ProjectFileSyncScope> {
  const task = await loadAgentTaskScope(pool, input);
  const actor = await resolveTurnActor(pool, {
    taskId: task.taskId,
    sessionId: task.sessionId,
    messageId: input.messageId,
  });
  if (!actor) throw new ForbiddenError("project-file tools need a turn sent by a signed-in teammate");
  return {
    ...task,
    actorUserId: actor.userId,
    actorUserRole: actor.userRole,
    actorTeamRole: actor.teamRole,
  };
}

export async function listAvailableProjectsForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { query?: string | null; limit?: number | null } = {},
): Promise<ProjectFileSyncProject[]> {
  const limit = clampInt(input.limit, 1, MAX_PROJECTS_LIMIT, DEFAULT_PROJECTS_LIMIT);
  const params: unknown[] = [scope.teamId, scope.actorUserId];
  const where = [
    "p.status = 'active'",
    `(p.team_id = $1 OR p.created_by = $2 OR EXISTS (
      SELECT 1 FROM project_collaborators pc
       WHERE pc.project_id = p.id AND pc.user_id = $2
    ))`,
  ];
  const query = input.query?.trim();
  if (query) {
    params.push(`%${escapeLike(query.toLowerCase())}%`);
    where.push(
      `(lower(p.name) LIKE $${params.length} ESCAPE '\\' OR lower(coalesce(p.slug, '')) LIKE $${params.length} ESCAPE '\\')`,
    );
  }
  params.push(scope.projectId ?? "00000000-0000-0000-0000-000000000000");
  params.push(limit * 3);
  const result = await pool.query<CandidateProjectRow>(
    `SELECT p.id::text,
            p.name,
            p.slug,
            p.kind,
            (SELECT COUNT(*)::text
               FROM project_files pf
              WHERE pf.project_id = p.id
                AND pf.deleted_at IS NULL
                AND pf.upload_status = 'active') AS file_count,
            (SELECT MAX(pf.updated_at)
               FROM project_files pf
              WHERE pf.project_id = p.id
                AND pf.deleted_at IS NULL
                AND pf.upload_status = 'active') AS updated_at
       FROM projects p
      WHERE ${where.join(" AND ")}
      ORDER BY (p.id = $${params.length - 1}) DESC, p.updated_at DESC, p.name ASC
      LIMIT $${params.length}`,
    params,
  );

  const projects: ProjectFileSyncProject[] = [];
  for (const row of result.rows) {
    const role = await authorizeProjectForAgent(pool, scope, row.id);
    if (!accessRoleAllows(role, "view")) continue;
    projects.push({
      id: row.id,
      name: row.name,
      slug: row.slug,
      kind: row.kind,
      role,
      currentProject: row.id === scope.projectId,
      fileCount: numeric(row.file_count) ?? 0,
      updatedAt: iso(row.updated_at),
    });
    if (projects.length >= limit) break;
  }
  return projects;
}

export async function listProjectFilesForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { sourceProjectId: string; query?: string | null; kind?: string | null; limit?: number | null },
): Promise<ProjectFileSyncFile[]> {
  await requireProjectAccess(pool, scope, input.sourceProjectId, "view", "source project");

  const limit = clampInt(input.limit, 1, MAX_FILES_LIMIT, DEFAULT_FILES_LIMIT);
  const params: unknown[] = [input.sourceProjectId];
  const where = ["pf.project_id = $1", "pf.deleted_at IS NULL", "pf.upload_status = 'active'"];
  const query = input.query?.trim();
  if (query) {
    params.push(`%${escapeLike(query.toLowerCase())}%`);
    // Search the RESOLVED path, not the bare name: a nested row's `name` is only
    // the leaf, so `query: "images"` could never find `images/hero.png`.
    // `resolved_path` below mirrors project-file-path.ts's precedence. It is a
    // filter only — the returned path still comes from the shared resolver — so
    // if the two ever drift the worst case is a search miss, never a wrong path.
    where.push(
      `(lower(${RESOLVED_PATH_SQL}) LIKE $${params.length} ESCAPE '\\' OR lower(coalesce(pf.purpose, '')) LIKE $${params.length} ESCAPE '\\')`,
    );
  }
  const kind = input.kind?.trim();
  if (kind) {
    params.push(kind);
    where.push(`pf.kind = $${params.length}`);
  }
  params.push(limit);
  const result = await pool.query<FileRow>(
    `${FOLDER_PATHS_CTE}
     SELECT pf.id::text,
            pf.project_id::text,
            pf.kind,
            pf.name,
            pf.parent_folder_id::text,
            pf.mime_type,
            pf.size_bytes,
            pf.storage_path,
            pf.external_url,
            pf.purpose,
            pf.labels,
            pf.metadata,
            pf.updated_at
       FROM project_files pf
       LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id
      WHERE ${where.join(" AND ")}
      ORDER BY pf.updated_at DESC, pf.name ASC
      LIMIT $${params.length}`,
    params,
  );
  const paths = await resolveProjectFilePaths(pool, input.sourceProjectId, result.rows);
  return result.rows.map((row) => serializeFileRow(row, paths.get(row.id) ?? row.name));
}

export async function prepareProjectFileCopiesForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  input: { sourceProjectId: string; fileIds: string[]; destinationDir?: string | null; storage?: StorageDriver },
): Promise<CopyProjectFilesResult> {
  await requireDestinationCanEdit(pool, scope);
  await requireProjectAccess(pool, scope, input.sourceProjectId, "view", "source project");

  const uniqueFileIds = [...new Set(input.fileIds)].slice(0, MAX_COPY_FILES);
  if (uniqueFileIds.length === 0) throw new Error("file_ids must contain at least one file id");
  for (const fileId of uniqueFileIds) {
    if (!isUuid(fileId)) throw new Error("file_ids must be UUIDs");
  }

  const sourceProject = await loadSourceProject(pool, input.sourceProjectId);
  const destinationDir = sanitizeDestinationDir(input.destinationDir ?? defaultDestinationDir(sourceProject.name));
  const storage = input.storage ?? getStorageDriver();
  const result = await pool.query<FileRow>(
    `SELECT id::text,
            project_id::text,
            kind,
            name,
            parent_folder_id::text,
            mime_type,
            size_bytes,
            storage_path,
            external_url,
            purpose,
            labels,
            metadata,
            updated_at
       FROM project_files
      WHERE project_id = $1
        AND id = ANY($2::uuid[])
        AND deleted_at IS NULL
        AND upload_status = 'active'`,
    [input.sourceProjectId, uniqueFileIds],
  );
  const rowsById = new Map(result.rows.map((row) => [row.id, row]));
  const pathsById = await resolveProjectFilePaths(pool, input.sourceProjectId, result.rows);
  const files: PreparedProjectFileCopy[] = [];
  const skipped: SkippedProjectFileCopy[] = [];
  let totalBytes = 0;

  for (const fileId of uniqueFileIds) {
    const row = rowsById.get(fileId);
    if (!row) {
      skipped.push({ fileId, reason: "not_found_or_inaccessible" });
      continue;
    }
    // Resolve the real folder-chain path (not the bare leaf `name`) so files with
    // the same leaf filename in different source folders keep their own folder
    // instead of colliding and getting renamed to `spec (1).md`.
    // Guard the real source path as well as the cleaned one: cleanup still
    // truncates long names, so `<117 chars>.pem` would otherwise pass as `….pe`.
    const sourcePath = pathsById.get(row.id) ?? row.name;
    const relName = sanitizeSourceFilePath(sourcePath, row.id);
    const suggestedPath = joinWorkspacePath(destinationDir, relName);
    if (!isSyncableWorkspacePath(sourcePath) || !isSyncableWorkspacePath(suggestedPath)) {
      skipped.push({ fileId, name: row.name, reason: "unsafe_destination_path" });
      continue;
    }

    const prepared = await loadCopyContent(storage, sourceProject, row);
    if (!prepared.ok) {
      skipped.push({ fileId, name: row.name, reason: prepared.reason });
      continue;
    }
    if (prepared.content.byteLength > MAX_COPY_FILE_BYTES) {
      skipped.push({ fileId, name: row.name, reason: "exceeds_single_file_limit" });
      continue;
    }
    if (totalBytes + prepared.content.byteLength > MAX_COPY_TOTAL_BYTES) {
      skipped.push({ fileId, name: row.name, reason: "exceeds_total_copy_limit" });
      continue;
    }
    totalBytes += prepared.content.byteLength;
    files.push({
      fileId,
      sourceProjectId: input.sourceProjectId,
      sourceProjectName: sourceProject.name,
      sourceName: row.name,
      suggestedPath,
      mimeType: prepared.mimeType,
      sizeBytes: prepared.content.byteLength,
      content: prepared.content,
    });
  }

  return { files, skipped };
}

export async function writeProjectFileCopiesToWorkspace(
  cwdPath: string,
  files: readonly PreparedProjectFileCopy[],
  conflictStrategy: ProjectFileCopyConflictStrategy = "rename",
): Promise<WriteProjectFileCopiesResult> {
  const root = resolve(cwdPath);
  const written: WrittenProjectFileCopy[] = [];
  const skipped: SkippedProjectFileCopy[] = [];
  for (const file of files) {
    const safePath = normalizeWorkspacePath(file.suggestedPath);
    if (!safePath || !isSyncableWorkspacePath(safePath)) {
      skipped.push({ fileId: file.fileId, name: file.sourceName, reason: "unsafe_destination_path" });
      continue;
    }
    const finalPath = await resolveConflict(root, safePath, conflictStrategy);
    if (!finalPath) {
      skipped.push({ fileId: file.fileId, name: file.sourceName, reason: "already_exists" });
      continue;
    }
    const abs = resolve(root, finalPath);
    if (!isPathInside(root, abs)) {
      skipped.push({ fileId: file.fileId, name: file.sourceName, reason: "unsafe_destination_path" });
      continue;
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.content);
    written.push({
      fileId: file.fileId,
      sourceName: file.sourceName,
      path: finalPath,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    });
  }
  return { written, skipped };
}

export function serializePreparedCopiesForBroker(files: readonly PreparedProjectFileCopy[]) {
  return files.map((file) => ({
    file_id: file.fileId,
    source_project_id: file.sourceProjectId,
    source_project_name: file.sourceProjectName,
    source_name: file.sourceName,
    suggested_path: file.suggestedPath,
    mime_type: file.mimeType,
    size_bytes: file.sizeBytes,
    content_base64: Buffer.from(file.content).toString("base64"),
  }));
}

export function preparedCopiesFromBrokerPayload(raw: unknown): PreparedProjectFileCopy[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): PreparedProjectFileCopy[] => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (
      !isUuid(row.file_id) ||
      !isUuid(row.source_project_id) ||
      typeof row.source_project_name !== "string" ||
      typeof row.source_name !== "string" ||
      typeof row.suggested_path !== "string" ||
      typeof row.mime_type !== "string" ||
      typeof row.size_bytes !== "number" ||
      typeof row.content_base64 !== "string"
    ) {
      return [];
    }
    const content = Buffer.from(row.content_base64, "base64");
    if (content.byteLength !== row.size_bytes) return [];
    return [
      {
        fileId: row.file_id,
        sourceProjectId: row.source_project_id,
        sourceProjectName: row.source_project_name,
        sourceName: row.source_name,
        suggestedPath: row.suggested_path,
        mimeType: row.mime_type,
        sizeBytes: row.size_bytes,
        content: new Uint8Array(content),
      },
    ];
  });
}

export function sanitizeDestinationDir(raw: string): string {
  const normalized = normalizeWorkspacePath(raw);
  if (!normalized) throw new Error("destination_dir must be a safe relative path");
  if (!isSyncableWorkspacePath(`${normalized}/file.txt`)) {
    throw new Error("destination_dir must not be hidden, reserved, or secret-like");
  }
  return normalized;
}

export function isSyncableWorkspacePath(relPath: string): boolean {
  const normalized = normalizeWorkspacePath(relPath);
  if (!normalized) return false;
  if (SECRET_RE.test(normalized)) return false;
  return !normalized.split("/").some((part) => part.startsWith("."));
}

function scopeAuthContext(
  scope: ProjectFileSyncScope,
): Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole"> {
  return {
    userId: scope.actorUserId,
    userRole: scope.actorUserRole,
    // The chat's team counts as the actor's current team only while they belong to it.
    teamId: scope.actorTeamRole ? scope.teamId : null,
    teamRole: scope.actorTeamRole,
  };
}

async function requireDestinationCanEdit(pool: PgPool, scope: ProjectFileSyncScope): Promise<void> {
  if (!scope.projectId) throw new Error("this chat is not attached to a destination project");
  await requireProjectAccess(pool, scope, scope.projectId, "edit", "destination project");
}

export async function requireCurrentProjectEditAccess(pool: PgPool, scope: ProjectFileSyncScope): Promise<string> {
  if (!scope.projectId) throw new Error("this chat is not attached to a project");
  await requireProjectAccess(pool, scope, scope.projectId, "edit", "project");
  return scope.projectId;
}

/** Edit access, minus a talent on the Marketplace grant: they edit the client's files but never delete them. */
export async function requireCurrentProjectDeleteAccess(pool: PgPool, scope: ProjectFileSyncScope): Promise<string> {
  if (!scope.projectId) throw new Error("this chat is not attached to a project");
  if (!isUuid(scope.projectId)) throw new Error("project id must be a UUID");
  const access = await resolveProjectAccess(pool, scope.projectId, scopeAuthContext(scope));
  if (!access || !accessRoleAllows(access.role, "edit")) throw new Error("no edit access to project");
  refuseExternalTalentDelete(access);
  return scope.projectId;
}

export async function requireCurrentProjectViewAccess(pool: PgPool, scope: ProjectFileSyncScope): Promise<string> {
  if (!scope.projectId) throw new Error("this chat is not attached to a project");
  await requireProjectAccess(pool, scope, scope.projectId, "view", "project");
  return scope.projectId;
}

async function requireProjectAccess(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  projectId: string,
  capability: "view" | "edit",
  label: string,
): Promise<ProjectAccessRole> {
  if (!isUuid(projectId)) throw new Error(`${label} id must be a UUID`);
  const role = await authorizeProjectForAgent(pool, scope, projectId);
  if (!accessRoleAllows(role, capability)) {
    throw new Error(`no ${capability} access to ${label}`);
  }
  return role;
}

async function authorizeProjectForAgent(
  pool: PgPool,
  scope: ProjectFileSyncScope,
  projectId: string,
): Promise<ProjectAccessRole> {
  return authorizeProjectForActor(pool, projectId, scopeAuthContext(scope));
}

async function loadSourceProject(pool: PgPool, sourceProjectId: string): Promise<SourceProjectRow> {
  const result = await pool.query<SourceProjectRow>(
    `SELECT id::text, name FROM projects WHERE id = $1 AND status = 'active'`,
    [sourceProjectId],
  );
  const row = result.rows[0];
  if (!row) throw new Error("source project not found");
  return row;
}

function serializeFileRow(row: FileRow, path: string): ProjectFileSyncFile {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    name: row.name,
    path,
    mimeType: row.mime_type,
    sizeBytes: numeric(row.size_bytes),
    purpose: row.purpose,
    labels: labels(row.labels),
    updatedAt: iso(row.updated_at),
  };
}

async function loadCopyContent(
  storage: StorageDriver,
  sourceProject: SourceProjectRow,
  row: FileRow,
): Promise<{ ok: true; content: Uint8Array; mimeType: string } | { ok: false; reason: string }> {
  if (row.kind === "link") {
    const text = renderLinkReference(sourceProject, row);
    return { ok: true, content: new TextEncoder().encode(text), mimeType: "text/markdown" };
  }
  if (!row.storage_path) return { ok: false, reason: "missing_storage_path" };
  const declaredSize = numeric(row.size_bytes);
  if (declaredSize !== null && declaredSize > MAX_COPY_FILE_BYTES)
    return { ok: false, reason: "exceeds_single_file_limit" };
  try {
    const stream = await storage.getStream(row.storage_path);
    const content = await streamToBytes(stream);
    return { ok: true, content, mimeType: row.mime_type ?? guessMime(row.name) };
  } catch {
    return { ok: false, reason: "missing_storage_object" };
  }
}

function renderLinkReference(sourceProject: SourceProjectRow, row: FileRow): string {
  return [
    `# ${row.name}`,
    "",
    `Source project: ${sourceProject.name}`,
    row.external_url ? `URL: ${row.external_url}` : null,
    row.purpose ? `Purpose: ${row.purpose}` : null,
    "",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

async function streamToBytes(stream: ReadableStream): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_COPY_FILE_BYTES) throw new Error("exceeds_single_file_limit");
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function defaultDestinationDir(projectName: string): string {
  return `project-sync/${slugify(projectName) || "source-project"}`;
}

function sanitizeSourceFilePath(name: string, fallbackId: string): string {
  const normalized = normalizeWorkspacePath(name);
  if (!normalized) return `${fallbackId}.bin`;
  const safeParts = normalized
    .split("/")
    .map((part) => sanitizePathPart(part))
    .filter(Boolean);
  return safeParts.join("/") || `${fallbackId}.bin`;
}

// Never strips a leading dot, so a hidden or secret-looking name such as `.env`
// reaches `isSyncableWorkspacePath` unchanged and is refused there.
function sanitizePathPart(part: string): string {
  return (
    part
      .replace(/[\0\r\n/\\]/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "file"
  );
}

function normalizeWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || part.includes("\0"))) return null;
  return parts.join("/");
}

function joinWorkspacePath(dir: string, relPath: string): string {
  return `${dir.replace(/\/+$/, "")}/${relPath.replace(/^\/+/, "")}`;
}

async function resolveConflict(
  root: string,
  relPath: string,
  strategy: ProjectFileCopyConflictStrategy,
): Promise<string | null> {
  if (strategy === "overwrite") return relPath;
  if (!(await exists(join(root, relPath)))) return relPath;
  if (strategy === "skip") return null;
  const dir = dirname(relPath);
  const base = basename(relPath);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; i <= 999; i += 1) {
    const next = joinWorkspacePath(dir === "." ? "" : dir, `${stem} (${i})${ext}`);
    if (!(await exists(join(root, next)))) return next;
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function clampInt(value: number | null | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

function numeric(value: string | number | null): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function labels(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return labels(parsed);
    } catch {
      return [];
    }
  }
  return [];
}

function iso(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function guessMime(name: string): string {
  const ext = extname(name).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".pdf":
      return "application/pdf";
    case ".md":
      return "text/markdown";
    case ".txt":
      return "text/plain";
    case ".json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}
