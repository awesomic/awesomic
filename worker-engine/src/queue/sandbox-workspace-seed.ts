import type { TurnTimingMarks } from "@/agent/turn-timing.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import {
  pushWorkspaceToSandbox,
  restorePersistentWorkspaceToSandbox,
  type WorkspaceBridgeResult,
} from "@/sandbox/file-bridge.ts";
import { projectIdFromProjectVmName } from "@/sandbox/project-vm-name.ts";
import { saveWorkspacePushBaseline } from "@/sandbox/workspace-push-baseline-store.ts";
import { markWorkspaceSeedTelemetry, resolveWorkspacePushMode } from "./workspace-push-telemetry.ts";

/** Bridge options shared by both seed paths; `incremental` is derived, never passed in. */
export interface SandboxWorkspaceSeedOptions {
  chatContextRoot?: string | null;
  sandboxProjectRoot?: string;
  sandboxChatContextRoot?: string;
}

export interface SandboxWorkspaceSeedDependencies {
  restorePersistentWorkspace?: typeof restorePersistentWorkspaceToSandbox;
  pushWorkspace?: typeof pushWorkspaceToSandbox;
}

export interface SandboxWorkspaceSeedInput {
  sandbox: SandboxHandle;
  workspaceDir: string;
  options: SandboxWorkspaceSeedOptions;
  restoreRequired: boolean;
  warmLeaseReused: boolean;
  marks: TurnTimingMarks;
  dependencies?: SandboxWorkspaceSeedDependencies;
}

/**
 * Run one workspace seed and record what it did.
 *
 * A turn can seed twice — the initial lease, then a replacement after the
 * sandbox vanishes — and both go through here so the second seed's description
 * replaces the first's in full rather than field by field at each call site.
 *
 * The duration covers the seed alone. Both admission callers seed capabilities
 * after it settles (both write the chat's provider trees), so timing the surrounding admission
 * would bill capability seeding to transfer, overstating exactly the number the
 * mode-by-mode throughput slice exists to read.
 *
 * Rejections propagate untouched: each caller owns its own failure policy
 * (quarantine, fail-closed, or a warned null), and the marks are already
 * written by then, so a failed seed is reported rather than left absent.
 */
export function startSandboxWorkspaceSeed(input: SandboxWorkspaceSeedInput): Promise<WorkspaceBridgeResult> {
  const freshDriveSession = input.sandbox.freshSession === true && Boolean(input.sandbox.projectDriveName);
  // A project VM's project root is its Drive, so there is nothing to restore
  // into it: the push carries only the chat's private context.
  const projectOnDrive = projectIdFromProjectVmName(input.sandbox.name ?? "") !== null;
  // A created or newly woken Drive-backed session has a fresh local disk even
  // when its persisted restore tag says complete, so it needs restore semantics.
  const mode = projectOnDrive
    ? resolveWorkspacePushMode({ restoreRequired: false, warmLeaseReused: input.warmLeaseReused })
    : freshDriveSession
      ? "restore"
      : resolveWorkspacePushMode({
          restoreRequired: input.restoreRequired,
          warmLeaseReused: input.warmLeaseReused,
        });
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  // Consume this acquire-only capability before any await. A failed seed may
  // be swallowed by a caller, but it must never authorize prefill on a live VM.
  input.sandbox.markWorkspaceSeeded?.();
  const seed =
    mode === "restore"
      ? (input.dependencies?.restorePersistentWorkspace ?? restorePersistentWorkspaceToSandbox)(
          input.sandbox,
          input.workspaceDir,
          { ...input.options, drivePrefillEligible: freshDriveSession },
        )
      : (input.dependencies?.pushWorkspace ?? pushWorkspaceToSandbox)(input.sandbox, input.workspaceDir, {
          incremental: mode === "incremental",
          ...input.options,
        });

  // The provider runs only after this resolves, so a turn that owes crash
  // recovery always left either its own baseline or none in the sandbox.
  const storeBaseline = (seeded: WorkspaceBridgeResult | null) =>
    saveWorkspacePushBaseline(
      input.sandbox,
      input.workspaceDir,
      input.options.chatContextRoot,
      seeded?.deletionBaseline,
    );
  return seed.then(
    async (seeded) => {
      markWorkspaceSeedTelemetry(input.marks, { mode, seeded, durationMs: elapsed() });
      await storeBaseline(seeded);
      return seeded;
    },
    async (error: unknown) => {
      markWorkspaceSeedTelemetry(input.marks, { mode, seeded: null, durationMs: elapsed() });
      await storeBaseline(null);
      throw error;
    },
  );
}
