/**
 * Link API wrapper — POST creates a link record; OG is fetched inline by
 * the server (see backend `routes/links.ts`) and surfaced in `metadata.og`.
 * Matches FINAL-PLAN §4.2.3 Reference mold + T1.A.5 backend contract.
 */

import { request } from "./client";
import type { ProjectFile } from "./files";

export interface CreateLinkInput {
  url: string;
  name?: string;
  purpose?: string | null;
  parentFolderId?: string | null;
}

export async function createLink(projectId: string, input: CreateLinkInput): Promise<ProjectFile> {
  const { file } = await request<{ file: ProjectFile }>(`/projects/${projectId}/links`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
  });
  return file;
}

export async function refreshLinkOg(fileId: string): Promise<ProjectFile> {
  const { file } = await request<{ file: ProjectFile }>(`/files/${fileId}/refresh-link`, {
    method: "POST",
  });
  return file;
}
