/**
 * DESIGN.md API wrapper. Supports the project-scope resolution + optimistic
 * If-Match write path from T1.A.6. The editor (T1.C.5) uses these to load
 * current content + surface 409 conflicts as a reload-and-retry.
 */

import { ApiError, request } from "./client";

export type DesignMdLevel = "project" | "team" | "folder";

export interface DesignMdSource {
  level: DesignMdLevel;
  content: string;
  updatedAt: string;
  /** Opaque version token for If-Match concurrent-edit gate. */
  etag: string;
}

export interface DesignMdResolution {
  effective: string;
  chain: DesignMdSource[];
}

export async function getProjectDesignMd(projectId: string): Promise<DesignMdResolution> {
  const { resolved } = await request<{ resolved: DesignMdResolution }>(`/projects/${projectId}/design-md`);
  return resolved;
}

export interface PutProjectDesignMdResult {
  fileId: string;
  versionId: string;
  versionNumber: number;
}

/**
 * Write the project-scope DESIGN.md. Pass the current `etag` (from the
 * chain's `project` entry) as `ifMatch` — a 409 means another tab or user
 * wrote a newer version; the caller should reload and re-prompt.
 */
export async function putProjectDesignMd(
  projectId: string,
  content: string,
  ifMatch: string | null,
): Promise<PutProjectDesignMdResult> {
  const headers: Record<string, string> = {};
  if (ifMatch) headers["If-Match"] = ifMatch;
  const res = await request<{
    file: { id: string };
    version: { id: string; versionNumber: number };
  }>(`/projects/${projectId}/design-md`, {
    method: "PUT",
    body: { content } as unknown as Record<string, unknown>,
    headers,
  });
  return {
    fileId: res.file.id,
    versionId: res.version.id,
    versionNumber: res.version.versionNumber,
  };
}

export interface ProjectUrlImport {
  id: string;
  sourceUrl: string;
  sourceDomain: string;
  /**
   * `partial` = some assets persisted to disk + DB before a later step
   * (DESIGN.md rewrite, screenshot save) crashed. Worker reports it via
   * the same `project_url_crawl_failed` SSE event channel as `failed`,
   * but with a non-zero `asset_count`. UI surfaces it as a warning, not
   * a hard error. See migration 075 + crawl-worker.
   */
  status: "queued" | "running" | "done" | "failed" | "partial";
  assetCount: number;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface CreateProjectDesignMdFromUrlResult extends PutProjectDesignMdResult {
  /**
   * Set when the backend kicked off a Playwright crawl behind the synchronous
   * draft DESIGN.md write. UI keeps the banner in "importing brand assets…"
   * mode until SSE delivers `project_url_crawled` for this import_id.
   */
  crawl: { importId: string; status: ProjectUrlImport["status"] } | null;
}

export async function createProjectDesignMdFromUrl(
  projectId: string,
  url: string,
): Promise<CreateProjectDesignMdFromUrlResult> {
  const res = await request<{
    file: { id: string };
    version: { id: string; versionNumber: number };
    crawl: { importId: string; status: ProjectUrlImport["status"] } | null;
  }>(`/projects/${projectId}/design-md/from-url`, {
    method: "POST",
    body: { url },
  });
  return {
    fileId: res.file.id,
    versionId: res.version.id,
    versionNumber: res.version.versionNumber,
    crawl: res.crawl ?? null,
  };
}

export async function listProjectUrlImports(projectId: string): Promise<ProjectUrlImport[]> {
  const res = await request<{ imports: ProjectUrlImport[] }>(`/projects/${projectId}/url-imports`);
  return res.imports;
}

/** `true` when the thrown error is the conflict response from a stale If-Match. */
export function isDesignMdConflict(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409;
}
