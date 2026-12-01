import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import {
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
  agentFilesystemPolicyWorkingRoot,
} from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { emptyCompleteCapabilitiesSeedResult, seedSandboxCapabilities } from "@/sandbox/capabilities-seed.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { completeRequiredWorkspaceRestore } from "./sandbox-turn-policy.ts";
import type { SandboxWorkspaceSeedDependencies } from "./sandbox-workspace-seed.ts";
import { startSandboxWorkspaceSeed } from "./sandbox-workspace-seed.ts";
import { seedAfterPushSettled } from "./saved-skill-catalog-readiness.ts";

/**
 * Admit a replacement sandbox's workspace after the original lease vanished
 * mid-turn.
 *
 * A recovery lease is always cold, so it seeds capabilities and the workspace
 * from scratch and must prove BOTH landed before any provider work runs. The
 * two proofs are deliberately independent:
 *
 * - A capability seed that skipped anything is a confinement failure: the
 *   sandbox cannot be trusted to hold the agent inside its policy roots.
 * - An incomplete workspace restore is NOT folded into that confinement error.
 *   `completeRequiredWorkspaceRestore` throws the typed diagnosis for exactly
 *   this condition, and routing through it keeps a deterministic cap failure
 *   settling on delivery 1 with a real cause the designer can act on, instead
 *   of degrading to an untyped confinement failure that burns the full retry
 *   budget behind a generic message.
 *
 * Extracted from agent-worker.ts so the ordering of those two checks — and the
 * fact that the restore check is reached only after capabilities pass — is
 * testable without driving a whole turn through a vanished sandbox.
 */
interface SandboxRecoveryAdmissionInput {
  sandbox: SandboxHandle;
  workspaceDir: string;
  provider: AgentProviderId;
  chatContextRoot: string | null | undefined;
  filesystemPolicy: AgentFilesystemPolicy | null | undefined;
  includeSavedSkillCatalog?: boolean;
  /**
   * Effective thin core: skip the classic capability seed on recovery too. Thin
   * Claude re-seeds its own expert tree; thin Codex advertises no handbook tree.
   * A task using the classic fallback must leave this false.
   */
  suppressCapabilitySeed?: boolean;
  marks: TurnTimingMarks;
  seedDependencies?: SandboxWorkspaceSeedDependencies;
  seedCapabilities?: typeof seedSandboxCapabilities;
}

/** The capability-seed root for a policy, matching the initial-lease call site. */
function capabilitySeedRoot(policy: AgentFilesystemPolicy | null | undefined): string | undefined {
  if (!policy) return undefined;
  return policy.kind === "agent_project_and_context_v1" ? policy.contextRoot : agentFilesystemPolicyWorkingRoot(policy);
}

function workspaceSeedOptions(
  chatContextRoot: string | null | undefined,
  policy: AgentFilesystemPolicy | null | undefined,
) {
  return {
    ...(chatContextRoot ? { chatContextRoot } : {}),
    ...(policy
      ? {
          sandboxProjectRoot: agentFilesystemPolicyWorkingRoot(policy),
          ...(policy.kind === "agent_project_and_context_v1" ? { sandboxChatContextRoot: policy.contextRoot } : {}),
        }
      : {}),
  };
}

/**
 * Pushes the workspace, then seeds capabilities, and admits both results.
 * Resolves with the bridge result the turn should treat as pushed; rejects with
 * the confinement error or the typed restore diagnosis, leaving quarantine and
 * lease disposal to the caller that owns them.
 */
export async function admitRecoveredSandboxWorkspace(
  input: SandboxRecoveryAdmissionInput,
): Promise<WorkspaceBridgeResult> {
  const workspacePush = startSandboxWorkspaceSeed({
    sandbox: input.sandbox,
    workspaceDir: input.workspaceDir,
    options: workspaceSeedOptions(input.chatContextRoot, input.filesystemPolicy),
    restoreRequired: input.sandbox.workspaceRestoreRequired === true,
    warmLeaseReused: false,
    marks: input.marks,
    ...(input.seedDependencies ? { dependencies: input.seedDependencies } : {}),
  });
  const capabilitySeed = seedAfterPushSettled(workspacePush, () =>
    input.suppressCapabilitySeed
      ? emptyCompleteCapabilitiesSeedResult()
      : (input.seedCapabilities ?? seedSandboxCapabilities)(
          input.sandbox,
          input.workspaceDir,
          input.provider,
          input.chatContextRoot,
          capabilitySeedRoot(input.filesystemPolicy),
          input.includeSavedSkillCatalog,
        ),
  );
  const [capabilityOutcome, restoreOutcome] = await Promise.allSettled([capabilitySeed, workspacePush]);

  if (capabilityOutcome.status === "rejected") throw capabilityOutcome.reason;
  if (restoreOutcome.status === "rejected") throw restoreOutcome.reason;
  const capabilities = capabilityOutcome.value;
  const restored = restoreOutcome.value;

  const catalogRequired = input.includeSavedSkillCatalog === true;
  if (!capabilities.staticCapabilitiesComplete || (catalogRequired && !capabilities.savedSkillCatalogDelivered)) {
    throw new AgentFilesystemConfinementUnavailableError(
      "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE: sandbox recovery restoration was incomplete",
    );
  }
  await completeRequiredWorkspaceRestore(input.sandbox, restored, input.workspaceDir);
  return restored;
}
