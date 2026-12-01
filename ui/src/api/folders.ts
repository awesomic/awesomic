/**
 * Folders API wrapper. Matches backend `routes/folders.ts` + migration 056.
 * Types live camelCase on the UI; client.ts handles snake↔camel at the
 * module boundary.
 *
 * NOTE: `slug`, `purpose`, `designMdPath`, `archivedAt` were on an earlier
 * draft of this type but never shipped in the backend schema — removed
 * (Codex /review — 2026-04-22). Add them back only when the corresponding
 * migration + route columns land.
 */

import { request } from "./client";
import { FolderListSchema, FolderSingleSchema } from "./schemas";

export interface ProjectFolder {
  id: string;
  projectId: string;
  parentFolderId: string | null;
  name: string;
  description: string | null;
  sortOrder: number;
  shareToken: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CreateFolderInput {
  name: string;
  parentFolderId?: string | null;
  description?: string | null;
}

export interface UpdateFolderInput {
  name?: string;
  parentFolderId?: string | null;
  description?: string | null;
}

export function buildListFoldersPath(projectId: string, parentFolderId?: string | null): string {
  const qs = parentFolderId ? `?${new URLSearchParams({ parent_folder_id: parentFolderId }).toString()}` : "";
  return `/projects/${projectId}/folders${qs}`;
}

export function buildListChildFoldersPath(projectId: string, parentFolderId: string | null): string {
  const qs = new URLSearchParams({ parent_folder_id: parentFolderId ?? "null" });
  return `/projects/${projectId}/folders?${qs.toString()}`;
}

export function buildCreateFolderRequest(
  projectId: string,
  input: CreateFolderInput,
): { path: string; body: Record<string, unknown> } {
  return {
    path: `/projects/${projectId}/folders`,
    body: input as unknown as Record<string, unknown>,
  };
}

export async function listFolders(projectId: string, parentFolderId?: string | null): Promise<ProjectFolder[]> {
  const { folders } = await request<{ folders: ProjectFolder[] }>(buildListFoldersPath(projectId, parentFolderId), {
    schema: FolderListSchema,
  });
  return folders;
}

export async function listChildFolders(projectId: string, parentFolderId: string | null): Promise<ProjectFolder[]> {
  const { folders } = await request<{ folders: ProjectFolder[] }>(
    buildListChildFoldersPath(projectId, parentFolderId),
    { schema: FolderListSchema },
  );
  return folders;
}

export async function createFolder(projectId: string, input: CreateFolderInput): Promise<ProjectFolder> {
  const { path, body } = buildCreateFolderRequest(projectId, input);
  const { folder } = await request<{ folder: ProjectFolder }>(path, {
    method: "POST",
    body,
    schema: FolderSingleSchema,
  });
  return folder;
}

export async function updateFolder(folderId: string, patch: UpdateFolderInput): Promise<ProjectFolder> {
  const { folder } = await request<{ folder: ProjectFolder }>(`/folders/${folderId}`, {
    method: "PATCH",
    body: patch as unknown as Record<string, unknown>,
    schema: FolderSingleSchema,
  });
  return folder;
}

export async function deleteFolder(folderId: string): Promise<void> {
  await request<void>(`/folders/${folderId}`, { method: "DELETE" });
}
