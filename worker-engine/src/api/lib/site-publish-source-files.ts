import type { PgPool } from "@/db/pool.ts";
import {
  FOLDER_PATHS_CTE,
  findLiveProjectFilesAtPath,
  RESOLVED_PATH_SQL,
  resolveProjectFilePathEntries,
} from "@/project-files/project-file-path.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";

export interface SitePublishSourceFileRow {
  id: string;
  project_id: string;
  kind: string;
  name: string;
  mime_type: string | null;
  storage_path: string | null;
  size_bytes: number | string | null;
  source_run_id: string | null;
  metadata: unknown;
  current_version_id: string | null;
  parent_folder_id?: string | null;
}

interface SitePublishSourceLookupRow extends SitePublishSourceFileRow {
  deleted_at: string | null;
  upload_status: string;
}

export interface SitePublishHomepagePage {
  path: string;
  status: string;
  html_storage_path: string | null;
  metadata: unknown;
}

export interface SitePublishHomepageResolution {
  file: SitePublishSourceFileRow;
  requestedFileId: string;
  mode: "live" | "same_path_replacement" | "configured_snapshot";
}

export type SitePublishSourceUnavailableReason = "unavailable" | "no_storage_path";

/** What the person can recognise: the site page and the file it is bound to. */
export interface SitePublishSourceLocation {
  filePath?: string;
  pagePath?: string;
}

function sitePublishSourceUnavailableMessage(
  reason: SitePublishSourceUnavailableReason,
  { filePath, pagePath }: SitePublishSourceLocation,
): string {
  const page = pagePath ? `The page ${pagePath}` : "A page of this website";
  const problem = reason === "unavailable" ? "was deleted" : "has no saved content";
  const file = filePath ? `"${filePath}", which ${problem}` : `a file that ${problem}`;
  return `${page} uses ${file}. Choose a new file for that page, then publish again.`;
}

/**
 * A configured site page points at a project file that cannot be published.
 * Only the person can fix that (pick a new file for the page), so it is a 409
 * with an actionable message, never a 500 the client retries.
 */
export class SitePublishSourceUnavailableError extends WorkerError {
  constructor(
    readonly fileId: string,
    readonly reason: SitePublishSourceUnavailableReason,
    readonly location: SitePublishSourceLocation = {},
  ) {
    super(sitePublishSourceUnavailableMessage(reason, location), "SITE_PUBLISH_SOURCE_UNAVAILABLE", 409);
    this.name = "SitePublishSourceUnavailableError";
  }

  /** The same failure, named by the site page whose binding is broken. */
  onPage(pagePath: string): SitePublishSourceUnavailableError {
    return new SitePublishSourceUnavailableError(this.fileId, this.reason, { ...this.location, pagePath });
  }
}

export function isSitePublishSourceUnavailableError(
  error: unknown,
  fileId?: string,
): error is SitePublishSourceUnavailableError {
  return error instanceof SitePublishSourceUnavailableError && (fileId === undefined || error.fileId === fileId);
}

function assertPublishableHtmlFile(file: SitePublishSourceFileRow): SitePublishSourceFileRow {
  if (file.kind !== "generated_artifact") {
    throw new ValidationError("only generated artifacts can be published as sites");
  }
  if (file.mime_type !== "text/html" && !file.name.toLowerCase().endsWith(".html")) {
    throw new ValidationError("only generated HTML artifacts can be published as sites");
  }
  return file;
}

export async function assertProjectFile(
  pool: PgPool,
  projectId: string,
  fileId: string,
): Promise<SitePublishSourceFileRow> {
  const res = await pool.query<SitePublishSourceFileRow>(
    `SELECT id, project_id, kind, name, mime_type, storage_path, size_bytes,
            source_run_id, metadata, current_version_id, parent_folder_id
       FROM project_files
      WHERE id = $1
        AND project_id = $2
        AND deleted_at IS NULL
        AND upload_status = 'active'`,
    [fileId, projectId],
  );
  const file = res.rows[0];
  if (!file) throw new NotFoundError("file", fileId);
  return assertPublishableHtmlFile(file);
}

/**
 * Resolve one exact live project-relative path without accepting storage paths
 * or caller-selected project identity. Multiple live rows claiming the path
 * fail closed; the generated-artifact/HTML policy remains owned by
 * `assertProjectFile` and is deliberately re-applied after resolution.
 */
export async function resolveProjectHtmlFileByPath(
  pool: PgPool,
  projectId: string,
  filePath: string,
): Promise<SitePublishSourceFileRow | null> {
  const matches = await findLiveProjectFilesAtPath(pool, projectId, filePath);
  if (matches.length > 1) {
    throw new ValidationError(`multiple project files resolve to ${filePath}; choose an unambiguous path`);
  }
  const match = matches[0];
  return match ? assertProjectFile(pool, projectId, match.id) : null;
}

/**
 * Resolve configured publish-page identities without treating a sync-created
 * project-file UUID as durable. A live exact UUID always wins. A tombstoned or
 * inactive UUID may resolve only to one live generated HTML artifact at the
 * same server-derived project path; every other state fails closed.
 *
 * The returned map remains keyed by the requested UUID so callers can bind the
 * configured page to the replacement row without silently dropping it.
 */
export async function resolveSitePublishSourceFiles(
  pool: PgPool,
  projectId: string,
  requestedFileIds: string[],
  options?: { tolerateUnavailable?: boolean },
): Promise<Map<string, SitePublishSourceFileRow>> {
  const uniqueIds = [...new Set(requestedFileIds)];
  const resolved = new Map<string, SitePublishSourceFileRow>();
  if (uniqueIds.length === 0) return resolved;

  const requestedResult = await pool.query<SitePublishSourceLookupRow>(
    `SELECT id, project_id, kind, name, mime_type, storage_path, size_bytes,
            source_run_id, metadata, current_version_id, parent_folder_id,
            deleted_at, upload_status
       FROM project_files
      WHERE project_id = $1
        AND id = ANY($2::uuid[])
        AND private_chat_id IS NULL`,
    [projectId, uniqueIds],
  );
  const requestedById = new Map(requestedResult.rows.map((row) => [row.id, row]));
  const staleRows: SitePublishSourceLookupRow[] = [];

  for (const id of uniqueIds) {
    const row = requestedById.get(id);
    if (!row) {
      const error = new SitePublishSourceUnavailableError(id, "unavailable");
      if (!options?.tolerateUnavailable) throw error;
      continue;
    }
    if (row.deleted_at === null && row.upload_status === "active") {
      const file = assertPublishableHtmlFile(row);
      if (!file.storage_path) {
        const error = new SitePublishSourceUnavailableError(id, "no_storage_path", { filePath: file.name });
        if (!options?.tolerateUnavailable) throw error;
        continue;
      }
      resolved.set(id, file);
    } else {
      assertPublishableHtmlFile(row);
      staleRows.push(row);
    }
  }

  if (staleRows.length === 0) return resolved;
  const stalePaths = await resolveProjectFilePathEntries(
    pool,
    projectId,
    staleRows.map((row) => ({ ...row, parent_folder_id: row.parent_folder_id ?? null })),
  );
  const requestedPaths = [...new Set([...stalePaths.values()].map((entry) => entry.path))];
  const candidatesResult = await pool.query<SitePublishSourceFileRow>(
    `${FOLDER_PATHS_CTE}
     SELECT pf.id, pf.project_id, pf.kind, pf.name, pf.mime_type, pf.storage_path,
            pf.size_bytes, pf.source_run_id, pf.metadata, pf.current_version_id, pf.parent_folder_id
       FROM project_files pf
       LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id
      WHERE pf.project_id = $1
        AND pf.kind = 'generated_artifact'
        AND pf.deleted_at IS NULL
        AND pf.upload_status = 'active'
        AND pf.storage_path IS NOT NULL
        AND (pf.mime_type = 'text/html' OR lower(pf.name) LIKE '%.html')
        AND ${RESOLVED_PATH_SQL} = ANY($2::text[])
      ORDER BY pf.id`,
    [projectId, requestedPaths],
  );
  const candidatePaths = await resolveProjectFilePathEntries(
    pool,
    projectId,
    candidatesResult.rows.map((row) => ({ ...row, parent_folder_id: row.parent_folder_id ?? null })),
  );
  const candidatesByPath = new Map<string, SitePublishSourceFileRow[]>();
  for (const candidate of candidatesResult.rows) {
    const path = candidatePaths.get(candidate.id)?.path;
    if (!path) continue;
    const matches = candidatesByPath.get(path) ?? [];
    matches.push(candidate);
    candidatesByPath.set(path, matches);
  }

  for (const row of staleRows) {
    const path = stalePaths.get(row.id)?.path;
    const candidates = path ? (candidatesByPath.get(path) ?? []) : [];
    if (candidates.length === 0) {
      const error = new SitePublishSourceUnavailableError(row.id, "unavailable", { filePath: path ?? row.name });
      if (!options?.tolerateUnavailable) throw error;
      continue;
    }
    if (candidates.length > 1) throw new Error(`site publish source is ambiguous: ${row.id}`);
    resolved.set(row.id, candidates[0] as SitePublishSourceFileRow);
  }
  return resolved;
}

function metadataSourceFileId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const sourceFileId = (metadata as Record<string, unknown>).source_file_id;
  return typeof sourceFileId === "string" && sourceFileId.length > 0 ? sourceFileId : null;
}

/**
 * Resolve the site's configured homepage before an explicit publish.
 *
 * A current `site_pages` binding is newer than the legacy `sites.root_file_id`
 * pointer and therefore wins. For migration-era homepage rows that have no
 * source UUID, one frozen snapshot may be used only when its storage key exactly
 * matches the same-project tombstoned root row. This is not a general storage-key
 * fallback: ambiguous replacement paths, conflicting page metadata, foreign
 * rows, and arbitrary snapshot keys keep failing closed.
 */
export async function resolveSitePublishHomepageSource(
  pool: PgPool,
  projectId: string,
  args: {
    rootFileId: string | null;
    homepagePath: string;
    pages: SitePublishHomepagePage[];
  },
): Promise<SitePublishHomepageResolution> {
  const homepagePages = args.pages.filter((page) => page.path === args.homepagePath && page.status === "ready");
  if (homepagePages.length > 1) throw new Error(`site publish homepage is ambiguous: ${args.homepagePath}`);
  const homepage = homepagePages[0] ?? null;
  const configuredSourceFileId = metadataSourceFileId(homepage?.metadata);
  const requestedFileId = configuredSourceFileId ?? args.rootFileId;
  if (!requestedFileId) throw new Error("site has no source file to publish");

  try {
    const resolved = (await resolveSitePublishSourceFiles(pool, projectId, [requestedFileId])).get(requestedFileId);
    if (!resolved) throw new SitePublishSourceUnavailableError(requestedFileId, "unavailable");
    return {
      file: resolved,
      requestedFileId,
      mode: resolved.id === requestedFileId ? "live" : "same_path_replacement",
    };
  } catch (error) {
    if (!isSitePublishSourceUnavailableError(error, requestedFileId)) throw error;
    if (
      error.reason !== "unavailable" ||
      !args.rootFileId ||
      requestedFileId !== args.rootFileId ||
      !homepage?.html_storage_path
    ) {
      throw error.onPage(args.homepagePath);
    }
  }

  const snapshotResult = await pool.query<SitePublishSourceLookupRow>(
    `SELECT id, project_id, kind, name, mime_type, storage_path, size_bytes,
            source_run_id, metadata, current_version_id, parent_folder_id,
            deleted_at, upload_status
       FROM project_files
      WHERE project_id = $1
        AND id = $2
        AND private_chat_id IS NULL
        AND (deleted_at IS NOT NULL OR upload_status <> 'active')`,
    [projectId, args.rootFileId],
  );
  const snapshot = snapshotResult.rows[0];
  if (!snapshot || !snapshot.storage_path || snapshot.storage_path !== homepage.html_storage_path) {
    throw new SitePublishSourceUnavailableError(args.rootFileId, "unavailable", {
      filePath: snapshot?.name,
      pagePath: args.homepagePath,
    });
  }
  assertPublishableHtmlFile(snapshot);
  return { file: snapshot, requestedFileId: args.rootFileId, mode: "configured_snapshot" };
}
