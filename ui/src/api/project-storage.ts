/**
 * Project storage usage API wrapper.
 *
 * Backend wire shape is snake_case; api/client.ts converts to camelCase before
 * Valibot validation, so consumers only see camelCase.
 */

import * as v from "valibot";
import { request } from "./client";

const StorageUsageGroupSchema = v.object({
  bytes: v.pipe(v.number(), v.minValue(0)),
  fileCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const ProjectStorageUsageSchema = v.object({
  totalBytes: v.pipe(v.number(), v.minValue(0)),
  fileCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  versionHistoryBytes: v.pipe(v.number(), v.minValue(0)),
  versionCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  byKind: v.array(v.object({ ...StorageUsageGroupSchema.entries, kind: v.string() })),
  byFolder: v.array(
    v.object({ ...StorageUsageGroupSchema.entries, folderId: v.nullable(v.string()), name: v.nullable(v.string()) }),
  ),
  other: StorageUsageGroupSchema,
  largestFiles: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      parentFolderId: v.nullable(v.string()),
      sizeBytes: v.pipe(v.number(), v.minValue(0)),
    }),
  ),
  disk: v.nullable(
    v.object({
      usedBytes: v.pipe(v.number(), v.minValue(0)),
      capacityBytes: v.nullable(v.pipe(v.number(), v.minValue(0))),
      measuredAt: v.string(),
      ignored: v.nullable(
        v.object({
          measuredAt: v.string(),
          entries: v.array(v.object({ entry: v.string(), bytes: v.pipe(v.number(), v.minValue(0)) })),
        }),
      ),
    }),
  ),
});

export type ProjectStorageUsage = v.InferOutput<typeof ProjectStorageUsageSchema>;

function buildProjectStorageUsagePath(projectId: string): string {
  return `/projects/${projectId}/storage`;
}

export async function getProjectStorageUsage(
  projectId: string,
  options?: { signal?: AbortSignal },
): Promise<ProjectStorageUsage> {
  return await request<ProjectStorageUsage>(buildProjectStorageUsagePath(projectId), {
    schema: ProjectStorageUsageSchema,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}
