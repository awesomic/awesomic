/**
 * Host-side workspace mutator for broker-authorized project-file mutations.
 *
 * Extracted from the server wiring so the >2,000 LOC server module stays pure
 * dispatch: it binds the durable scope/target authority to the Vercel
 * host-attested descriptor mutation, and fails closed on any transport that
 * cannot carry that authority.
 */

import { ProjectFileWorkspaceVerificationUnavailableError } from "@/project-files/agent-project-file-organize.ts";
import { mutateVercelProjectFileWorkspace } from "@/sandbox/backends/vercel.ts";
import type { ProjectFileWorkspaceMutator } from "@/sandbox/proxy/project-files.ts";

export const hostProjectFileWorkspaceMutator: ProjectFileWorkspaceMutator = async ({
  sandboxName,
  runtimeServerId,
  scope,
  operation,
  target,
  content,
}) => {
  if (runtimeServerId) {
    // The persistent runner does not yet expose a typed, host-owned
    // descriptor mutation RPC. Never fall back to trusting a
    // sandbox-supplied proof or to an unconfined command.
    throw new ProjectFileWorkspaceVerificationUnavailableError();
  }
  if (!scope.claimedCwdPath || !target.workspacePath || target.sizeBytes === null || !target.sha256) {
    throw new Error("project-file workspace attestation authority is incomplete");
  }
  return mutateVercelProjectFileWorkspace({
    taskId: scope.taskId,
    projectId: scope.projectId,
    claimedCwdPath: scope.claimedCwdPath,
    sandboxName,
    operation,
    workspacePath: target.workspacePath,
    sizeBytes: target.sizeBytes,
    sha256: target.sha256,
    content,
  });
};
