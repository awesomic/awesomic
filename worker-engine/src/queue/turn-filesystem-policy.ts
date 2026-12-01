/**
 * The filesystem policy a turn starts with, extracted from `agent-worker.ts`
 * unchanged. On a runtime the roots are the runtime's physical paths; on the
 * host they are the host workspace and chat context.
 */

import { posix } from "node:path";
import { buildAgentTurnFilesystemPolicy } from "@/agent/agent-filesystem-policy-builder.ts";
import { hostAgentRuntimeReadExecuteRoots } from "@/agent/providers/filesystem-confinement.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import { runnerRuntimeReadExecuteRoots } from "@/runtime/runner-bootstrap.ts";
import { RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS } from "@/runtime/runner-filesystem-policy.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

export function initialTurnFilesystemPolicy(input: {
  runtimeBackendKind: RuntimeBackendKind;
  runnerVersion: string | null;
  /** The acquired runtime's workspace root; absent on the host. */
  runtimeRoot: string | undefined;
  workspaceModelEnabled: boolean;
  taskId: string;
  sessionId: string;
  projectId: string | null;
  cwdPath: string;
  chatContextRoot: string | null;
}): AgentFilesystemPolicy {
  const { runtimeRoot, taskId, sessionId } = input;
  const runtimeReadExecuteRoots =
    input.runtimeBackendKind === "host"
      ? hostAgentRuntimeReadExecuteRoots()
      : isRunnerRuntimeProvider(input.runtimeBackendKind)
        ? runnerRuntimeReadExecuteRoots(input.runnerVersion)
        : RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS;
  if (!input.workspaceModelEnabled) {
    return buildAgentTurnFilesystemPolicy({
      workspaceModelEnabled: false,
      taskId,
      taskRoot: runtimeRoot ? posix.join(runtimeRoot, "artifacts", taskId) : posix.resolve(input.cwdPath),
      sessionId,
      runtimeReadExecuteRoots,
      authReadRoots: [],
    });
  }
  const { projectId, chatContextRoot } = input;
  if (!projectId || !chatContextRoot) {
    throw new Error("shared project agent filesystem authority is incomplete");
  }
  const projectRoot = runtimeRoot
    ? posix.join(runtimeRoot, "artifacts", "projects", projectId)
    : posix.resolve(input.cwdPath);
  const contextRoot = runtimeRoot
    ? posix.join(runtimeRoot, "artifacts", ".somic-chat-contexts", projectId, posix.basename(chatContextRoot))
    : posix.resolve(chatContextRoot);
  return buildAgentTurnFilesystemPolicy({
    workspaceModelEnabled: true,
    taskId,
    projectId,
    projectRoot,
    contextRoot,
    sessionId,
    runtimeReadExecuteRoots,
    authReadRoots: [],
  });
}
