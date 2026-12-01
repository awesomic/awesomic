import type { SavedSkillCatalogStatus } from "@/agent/runtime-manual-skill-materialization.ts";
import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import {
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
  agentFilesystemPolicyWorkingRoot,
} from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { WorkspaceBridgeContextIncompleteError } from "@/sandbox/bridge-diagnosis.ts";
import {
  type CapabilitiesSeedResult,
  emptyCompleteCapabilitiesSeedResult,
  seedSandboxCapabilities,
} from "@/sandbox/capabilities-seed.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { SandboxWorkspaceSeedDependencies } from "./sandbox-workspace-seed.ts";
import { startSandboxWorkspaceSeed } from "./sandbox-workspace-seed.ts";

interface InitialSavedSkillSandboxAdmissionInput {
  sandbox: SandboxHandle;
  workspaceDir: string;
  provider: AgentProviderId;
  chatContextRoot: string | null | undefined;
  filesystemPolicy: AgentFilesystemPolicy | null | undefined;
  savedSkillCatalogStatus: SavedSkillCatalogStatus | undefined;
  includeSavedSkillCatalog: boolean;
  /**
   * Effective thin core: skip the classic capability seed entirely. Thin Claude
   * seeds its own expert-skills tree at provider-run time; thin Codex deliberately
   * advertises no undelivered handbook tree. A task that fell back to the classic
   * core must leave this false. The workspace push still runs either way.
   */
  suppressCapabilitySeed?: boolean;
  restoreRequired: boolean;
  warmLeaseReused: boolean;
  marks: TurnTimingMarks;
  seedDependencies?: SandboxWorkspaceSeedDependencies;
  seedCapabilities?: typeof seedSandboxCapabilities;
  onWorkspaceContextIncomplete?: (error: WorkspaceBridgeContextIncompleteError) => Promise<void>;
  onWorkspacePushFailure?: (error: unknown) => void;
  onCapabilitySeedFailure?: (error: unknown) => void;
  onCapabilityAdmissionFailure?: (error: unknown) => Promise<void>;
}

interface InitialSavedSkillSandboxAdmission {
  pushed: WorkspaceBridgeResult | null;
  seeded: CapabilitiesSeedResult;
  savedSkillCatalogStatus: SavedSkillCatalogStatus | undefined;
}

/** A host-ready catalog is advertised only after sandbox delivery completed. */
export function savedSkillCatalogStatusAfterSandboxSeed(
  status: SavedSkillCatalogStatus | undefined,
  seedResult: CapabilitiesSeedResult | null,
): SavedSkillCatalogStatus | undefined {
  if (status !== "ready") return status;
  if (!seedResult) return "unavailable";
  return seedResult.savedSkillCatalogDelivered ? "ready" : "unavailable";
}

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
 * Pushes the workspace, then seeds capabilities (both write the provider trees), and
 * returns the prompt-facing saved-Skill catalog status only after admission.
 *
 * Lifecycle flags and runtime fencing stay with agent-worker; callbacks keep
 * their ordering testable without moving that authority into this helper.
 */
export async function admitInitialSavedSkillSandbox(
  input: InitialSavedSkillSandboxAdmissionInput,
): Promise<InitialSavedSkillSandboxAdmission> {
  const workspacePush = startSandboxWorkspaceSeed({
    sandbox: input.sandbox,
    workspaceDir: input.workspaceDir,
    options: workspaceSeedOptions(input.chatContextRoot, input.filesystemPolicy),
    restoreRequired: input.restoreRequired,
    warmLeaseReused: input.warmLeaseReused,
    marks: input.marks,
    ...(input.seedDependencies ? { dependencies: input.seedDependencies } : {}),
  }).catch(async (error) => {
    if (error instanceof WorkspaceBridgeContextIncompleteError) {
      await input.onWorkspaceContextIncomplete?.(error);
      throw error;
    }
    input.onWorkspacePushFailure?.(error);
    return null;
  });
  // After the push, never beside it: the chat-context push writes the same provider
  // trees (.claude/.codex/.opencode skills) the seed clears and restores, and a clear
  // racing those writes fails ("Directory not empty") or leaves what it meant to remove.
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
        ).catch((error) => {
          input.onCapabilitySeedFailure?.(error);
          throw error;
        }),
  );
  const [seedOutcome, pushOutcome] = await Promise.allSettled([capabilitySeed, workspacePush]);
  const seeded = seedOutcome.status === "fulfilled" ? seedOutcome.value : null;
  const capabilityAdmissionError =
    seedOutcome.status === "rejected"
      ? seedOutcome.reason
      : !seedOutcome.value.staticCapabilitiesComplete
        ? new AgentFilesystemConfinementUnavailableError(
            "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE: sandbox capability restoration was incomplete",
          )
        : null;

  if (capabilityAdmissionError) {
    await input.onCapabilityAdmissionFailure?.(capabilityAdmissionError);
    if (pushOutcome.status === "rejected") throw pushOutcome.reason;
    throw capabilityAdmissionError;
  }
  if (pushOutcome.status === "rejected") throw pushOutcome.reason;
  if (!seeded) {
    throw new AgentFilesystemConfinementUnavailableError(
      "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE: sandbox capability result was absent",
    );
  }
  return {
    pushed: pushOutcome.value,
    seeded,
    savedSkillCatalogStatus: savedSkillCatalogStatusAfterSandboxSeed(input.savedSkillCatalogStatus, seeded),
  };
}

/** Wait for a provider-tree-writing workspace push to settle before another writer starts. */
export async function seedAfterPushSettled<T>(workspacePush: Promise<unknown>, seed: () => T | Promise<T>): Promise<T> {
  await workspacePush.then(
    () => undefined,
    () => undefined,
  );
  return seed();
}
