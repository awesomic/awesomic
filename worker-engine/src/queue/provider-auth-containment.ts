import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { ProviderAuthRuntimeRetirementInput } from "@/runtime/provider-auth-runtime-retirement.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { RuntimeTurnLockLease } from "./runtime-turn-lock.ts";

export interface ProviderAuthContainmentReleaseInput {
  runtimeDestroyed?: boolean;
  retirementQueued?: boolean;
  retirementServerId?: string;
}

export type ProviderAuthContainmentRelease = (input?: ProviderAuthContainmentReleaseInput) => Promise<void>;

export function shouldRetainProviderAuthRuntimeFence(input: {
  credentialReleaseFailed: boolean;
  containmentIndeterminate: boolean;
  runtimeKind: RuntimeBackendKind;
  persistentRuntimeRetirementOwned: boolean;
  releaseContainmentRetained: boolean;
}): boolean {
  return (
    input.credentialReleaseFailed &&
    (input.containmentIndeterminate ||
      (isRunnerRuntimeProvider(input.runtimeKind) && !input.persistentRuntimeRetirementOwned) ||
      (input.runtimeKind === "vercel" && input.releaseContainmentRetained))
  );
}

export function createProviderAuthDestroyedRelease(input: {
  releaseContainment(): Promise<void>;
  releaseRuntimeFence(): Promise<void>;
}): () => Promise<void> {
  let containmentReleased = false;
  let completed = false;
  let inFlight: Promise<void> | null = null;

  return async () => {
    if (completed) return;
    inFlight ??= (async () => {
      if (!containmentReleased) {
        await input.releaseContainment();
        containmentReleased = true;
      }
      await input.releaseRuntimeFence();
      completed = true;
    })();
    try {
      await inFlight;
    } finally {
      if (!completed) inFlight = null;
    }
  };
}

/** Transfer a failed credential cleanup to the persistent runtime retirement owner using this turn's held locks. */
export async function retireProviderAuthRuntimeWithHeldLocks(input: {
  retire?: (retirement: ProviderAuthRuntimeRetirementInput) => Promise<"retired" | "pending">;
  serverId: string;
  runtimeLease: RuntimeTurnLockLease | null;
  projectLease: RuntimeTurnLockLease | null;
  finalizingSessionId: string;
  releaseContainment: ProviderAuthContainmentRelease | null;
}): Promise<"retired" | "pending"> {
  if (!input.retire) throw new Error("Persistent runtime retirement owner is unavailable");
  if (!input.runtimeLease || !input.projectLease) {
    throw new Error("Provider auth runtime lock ownership is unavailable during retirement");
  }
  return input.retire({
    serverId: input.serverId,
    heldLocks: { runtime: input.runtimeLease, project: input.projectLease },
    finalizingSessionId: input.finalizingSessionId,
    releaseContainment: input.releaseContainment,
  });
}

export function providerAuthMaterializationContainment(input: {
  activeTurnExists: boolean;
  errors: readonly unknown[];
}): { releaseContainment: ProviderAuthContainmentRelease } | null {
  if (input.activeTurnExists) return null;
  const error = input.errors.find(
    (candidate): candidate is ProviderSubscriptionTurnError =>
      candidate instanceof ProviderSubscriptionTurnError && candidate.releaseBlocked,
  );
  if (!error) return null;
  return {
    releaseContainment:
      error.releaseContainment ??
      (async () => {
        throw new Error("Provider credential containment callback is unavailable");
      }),
  };
}

export function createHostProviderAuthContainmentManager() {
  let blocked: {
    releaseContainment: ProviderAuthContainmentRelease;
    runtimeTurnLockLease: RuntimeTurnLockLease | null;
    containmentReleased: boolean;
  } | null = null;
  let recovery: Promise<void> | null = null;

  function retain(input: {
    releaseContainment: ProviderAuthContainmentRelease;
    runtimeTurnLockLease: RuntimeTurnLockLease | null;
  }): void {
    if (blocked) throw new Error("Host provider-auth containment is already retained");
    blocked = { ...input, containmentReleased: false };
  }

  async function recover(): Promise<void> {
    if (!blocked) return;
    if (recovery) return recovery;
    const retained = blocked;
    recovery = (async () => {
      if (!retained.containmentReleased) {
        await retained.releaseContainment();
        retained.containmentReleased = true;
      }
      await retained.runtimeTurnLockLease?.release();
      if (blocked === retained) blocked = null;
    })().finally(() => {
      recovery = null;
    });
    return recovery;
  }

  return { recover, retain };
}
