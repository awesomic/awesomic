import { open } from "node:fs/promises";
import { DIRECTORY_OPEN_FLAGS } from "@/agent/directory-fd.ts";
import { detectMime, resolveClaimedWorkspaceMode } from "@/agent/workspace.ts";
import { readWorkspaceFileForSyncAt, syncWorkspaceFileToProjectFiles } from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";

/** Project exactly one server-read workspace file into durable project_files. */
export async function projectClaimedHostWorkspaceFile(
  pool: PgPool,
  scope: ProjectFileSyncScope & { projectId: string },
  path: string,
): Promise<Uint8Array> {
  if (!scope.claimedCwdPath) throw new ValidationError("site source workspace is unavailable");
  resolveClaimedWorkspaceMode(scope.taskId, scope.projectId, scope.claimedCwdPath);
  const root = await open(scope.claimedCwdPath, DIRECTORY_OPEN_FLAGS);
  try {
    const read = readWorkspaceFileForSyncAt(root.fd, { path, mimeType: detectMime(path) });
    if (read.kind === "absent") throw new NotFoundError("file", path);
    if (read.kind === "unsafe") throw new ValidationError(`workspace file cannot be projected: ${read.reason}`);
    await projectWorkspaceFileBytes(pool, scope, path, read.bytes);
    return read.bytes;
  } finally {
    await root.close();
  }
}

export async function projectWorkspaceFileBytes(
  pool: PgPool,
  scope: ProjectFileSyncScope & { projectId: string },
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  if (!scope.sessionId) throw new ValidationError("site source session is unavailable");
  await syncWorkspaceFileToProjectFiles(pool, {
    taskId: scope.taskId,
    sessionId: scope.sessionId,
    path,
    sourceKind: "agent_write",
    bytes,
  });
}
