/**
 * The end-of-turn pull of a sandbox turn's workspace into the host copy,
 * extracted from `agent-worker.ts` unchanged. A failed pull is reported, not
 * thrown, except a chat-context failure, which the caller records and which
 * then fails the turn.
 */

import { TURN_TIMING_FIELD_NAMES, type TurnTimingMarks } from "@/agent/turn-timing.ts";
import { type AgentFilesystemPolicy, agentFilesystemPolicyWorkingRoot } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { WorkspaceBridgeContextIncompleteError } from "@/sandbox/bridge-diagnosis.ts";
import { pullWorkspaceFromSandbox, type WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import { formatErrorChain, type Logger } from "@/shared/logger.ts";

export interface TurnWorkspacePullInput {
  sandbox: SandboxHandle;
  cwdPath: string;
  taskId: string;
  pushed: WorkspaceBridgeResult | null;
  chatContextRoot: string | null;
  filesystemPolicy: AgentFilesystemPolicy | undefined;
  marks: TurnTimingMarks;
  log: Logger;
  pullWorkspace?: typeof pullWorkspaceFromSandbox;
  /** Records the chat-context failure before it fails the turn. */
  onContextIncomplete: (error: WorkspaceBridgeContextIncompleteError) => Promise<void>;
}

export interface TurnWorkspacePull {
  pulled: WorkspaceBridgeResult | null;
  failed: boolean;
}

export async function pullTurnWorkspace(input: TurnWorkspacePullInput): Promise<TurnWorkspacePull> {
  const policy = input.filesystemPolicy;
  const startedAt = Date.now();
  let failed = false;
  const pulled = await (input.pullWorkspace ?? pullWorkspaceFromSandbox)(input.sandbox, input.cwdPath, {
    allowHostDeletions: input.pushed?.deletionBaseline !== undefined,
    pushFailedPaths: input.pushed?.failedPaths ?? [],
    pushDeletionBaseline: input.pushed?.deletionBaseline,
    ...(input.chatContextRoot ? { chatContextRoot: input.chatContextRoot } : {}),
    ...(policy
      ? {
          sandboxProjectRoot: agentFilesystemPolicyWorkingRoot(policy),
          ...(policy.kind === "agent_project_and_context_v1" ? { sandboxChatContextRoot: policy.contextRoot } : {}),
        }
      : {}),
  }).catch(async (err) => {
    input.log.error("sandbox extract (pull) failed", { task_id: input.taskId, error: formatErrorChain(err) });
    if (err instanceof WorkspaceBridgeContextIncompleteError) {
      await input.onContextIncomplete(err);
      throw err;
    }
    failed = true;
    return null;
  });
  input.marks.mark(TURN_TIMING_FIELD_NAMES.pullMs, Math.max(0, Date.now() - startedAt));
  input.log.info("sandbox extracted", {
    task_id: input.taskId,
    pull_completion: pulled?.completion ?? "incomplete",
    pull_truncation_kind: pulled?.truncation?.kind ?? null,
    pull_manifest_complete: pulled?.truncation?.manifestComplete ?? pulled?.completion === "completed",
    files_pulled: pulled?.count ?? 0,
    files_deleted: pulled?.deleted ?? 0,
    pull_skipped: pulled?.skipped ?? {},
  });
  return { pulled, failed };
}
