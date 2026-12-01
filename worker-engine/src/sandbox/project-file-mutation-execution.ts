/**
 * Orchestration for one broker-authorized project-file workspace mutation.
 *
 * Extracted from the Vercel backend so the ordering rule below is testable
 * without a live sandbox: the attestor can fail *after* it has already mutated
 * the workspace (a truncated stdout, an unparseable proof), and in that case the
 * caller never receives an execution handle and therefore has nothing to
 * compensate with. The inverse has to be attempted here, while the durable
 * bytes are still staged, or the sandbox copy is silently left missing.
 */

import type { ProjectFileMutationFilesystemProof } from "@/project-files/agent-project-file-organize.ts";

export type ProjectFileWorkspaceOperation = "delete" | "restore";

export interface ProjectFileWorkspaceMutationExecutor {
  operation: ProjectFileWorkspaceOperation;
  /** Runs the attested mutation. Throws if the proof is missing or unparseable. */
  execute: (
    operation: ProjectFileWorkspaceOperation,
    expectedIdentity?: { dev: string; ino: string },
  ) => Promise<ProjectFileMutationFilesystemProof>;
  /** Removes the staged durable bytes. Must run last — the inverse needs them. */
  finalize: () => Promise<void>;
}

export interface ProjectFileWorkspaceMutationExecution {
  filesystemProof: ProjectFileMutationFilesystemProof;
  compensate: () => Promise<void>;
  finalize: () => Promise<void>;
}

/**
 * Runs the mutation and returns the handle the broker commits against. On
 * failure it converges the workspace back toward the durable row before
 * rethrowing, because the commit never ran and the row is therefore unchanged.
 */
export async function runProjectFileWorkspaceMutation(
  input: ProjectFileWorkspaceMutationExecutor,
): Promise<ProjectFileWorkspaceMutationExecution> {
  const { operation, execute, finalize } = input;
  try {
    const filesystemProof = await execute(operation);
    return {
      filesystemProof,
      compensate: () =>
        operation === "delete"
          ? // A delete without a before-identity found the file already gone and
            // removed nothing, so undoing it must not write the file back.
            filesystemProof.beforeIdentity
            ? execute("restore").then(() => undefined)
            : Promise.resolve()
          : execute("delete", filesystemProof.afterIdentity).then(() => undefined),
      finalize,
    };
  } catch (error) {
    // A present file is the consistent state after a failed delete: the commit
    // never ran, so the row is still active. When the delete never actually
    // happened this rewrites identical bytes and is a no-op.
    //
    // Only the delete direction is compensated. Undoing a failed restore means
    // deleting, and the identity guard that makes a delete safe comes from the
    // proof this path failed to produce; a blind delete could remove the wrong
    // file. Compensation is best effort — the original failure is what the
    // caller must see, so a failed inverse never replaces it.
    if (operation === "delete") {
      await execute("restore").catch(() => undefined);
    }
    await finalize().catch(() => undefined);
    throw error;
  }
}
