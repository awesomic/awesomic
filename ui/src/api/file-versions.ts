/**
 * File version-history API for the preview version switcher. Backed by
 * `project_file_versions`; the backend returns snake_case and api/client
 * converts to camelCase before Valibot validation, so page code consumes typed
 * camelCase data only.
 */

import * as v from "valibot";
import { request } from "./client";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

const FileVersionSchema = v.object({
  versionNumber: v.number(),
  createdAt: v.string(),
  sizeBytes: v.number(),
  checksumSha256: v.nullable(v.string()),
  changeNote: v.nullable(v.string()),
});

export const FileVersionsResponseSchema = v.object({
  versions: v.array(FileVersionSchema),
});

export type FileVersion = v.InferOutput<typeof FileVersionSchema>;
export type FileVersionsResponse = v.InferOutput<typeof FileVersionsResponseSchema>;

/** A pinned historical version of a project file, used to drive the preview. */
export interface PreviewVersionSource {
  fileId: string;
  versionNumber: number;
}

export function buildFileVersionsPath(fileId: string): string {
  return `/files/${fileId}/versions`;
}

/** Absolute URL for one historical version's bytes (fetched with an auth header). */
export function buildFileVersionContentUrl(fileId: string, versionNumber: number): string {
  return new URL(`${API_BASE}/files/${fileId}/versions/${versionNumber}/content`, window.location.origin).toString();
}

/** Version history for a project file, newest first. */
export async function listFileVersions(fileId: string): Promise<FileVersion[]> {
  const res = await request<FileVersionsResponse>(buildFileVersionsPath(fileId), {
    schema: FileVersionsResponseSchema,
  });
  return res.versions;
}
