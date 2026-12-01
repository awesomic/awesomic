/**
 * The agent's verified delete and restore of one project file (the sandbox
 * file broker's commit actions) on a project whose tree is its Drive. It does
 * what the host workspace mutator does for the host tree: check the bytes still
 * match the inspected fingerprint, change the Drive, prove it, and undo it if
 * the durable commit then fails. A delete whose path is already gone from the
 * Drive, or that the project ignores, removes only the Files row. Restored
 * bytes stream from storage (L3 item 6).
 */

import { createHash } from "node:crypto";
import { matchesWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { loadDriveIgnoreRules } from "@/sandbox/drive-runtime-config.ts";
import type {
  HostProjectFileWorkspaceMutationExecution,
  PreparedProjectFileMutation,
} from "./agent-project-file-organize.ts";
import type { FilesDriveWrite } from "./drive-write-through.ts";

export async function mutateProjectFileOnDrive(
  drive: FilesDriveWrite,
  operation: "delete" | "restore",
  target: PreparedProjectFileMutation,
): Promise<HostProjectFileWorkspaceMutationExecution> {
  const path = target.workspacePath;
  if (!path || !target.storagePath || target.sizeBytes === null || !target.sha256) {
    throw new Error("Drive file mutation needs a workspace path and a durable version");
  }
  const stored = {
    kind: "write_stored" as const,
    path,
    fileId: target.fileId,
    storageKey: target.storagePath,
    sizeBytes: target.sizeBytes,
    exclusive: true,
  };
  const removal = { kind: "delete" as const, paths: [path] };
  const proof = {
    workspacePath: path,
    sizeBytes: target.sizeBytes,
    sha256: target.sha256,
    attestedBy: "drive" as const,
  };
  if (operation === "delete") {
    // The byte check below guards against deleting a newer copy someone made after
    // the inspection; it is not a permission check (the agent can already `rm` on
    // the Drive). A path the project ignores is the Drive's own: Files keeps only a
    // copy saved before the rule, which the mirror never refreshes, so its bytes can
    // never match. The row goes and the Drive file stays, as a Files-tab delete does.
    const ignore = await loadDriveIgnoreRules(drive.lease);
    if (ignore.usable && matchesWorkspaceIgnoreRules(path, ignore.rules)) {
      return {
        filesystemProof: { kind: "workspace_deleted", afterState: "ignored", ...proof },
        compensate: async () => undefined,
        finalize: async () => undefined,
      };
    }
    const bytes = await drive.lease.readFile(path, { maxBytes: target.sizeBytes });
    if (bytes && createHash("sha256").update(bytes).digest("hex") !== target.sha256.toLowerCase()) {
      throw new Error("Drive file changed after it was inspected");
    }
    // Already gone from the Drive: there is nothing newer to protect, only the row
    // goes — and a failed commit must not write back a file the Drive no longer had.
    if (bytes) await drive.apply([removal]);
    return {
      filesystemProof: { kind: "workspace_deleted", afterState: "absent", ...proof },
      compensate: bytes ? () => drive.apply([stored]) : async () => undefined,
      finalize: async () => undefined,
    };
  }
  await drive.apply([stored]);
  return {
    filesystemProof: { kind: "workspace_restored", ...proof },
    compensate: () => drive.apply([removal]),
    finalize: async () => undefined,
  };
}
