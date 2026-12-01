import { describe, expect, test } from "bun:test";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import {
  createHostProviderAuthContainmentManager,
  createProviderAuthDestroyedRelease,
  providerAuthMaterializationContainment,
  shouldRetainProviderAuthRuntimeFence,
} from "../provider-auth-containment.ts";

describe("persistent provider-auth runtime fence", () => {
  test.each([
    "digitalocean",
    RUNTIME_PROVIDER_CLOUD_RUNNER,
  ] as const)("retains the %s fence until provider retirement succeeds", (runtimeKind) => {
    const base = {
      credentialReleaseFailed: true,
      containmentIndeterminate: false,
      runtimeKind,
      releaseContainmentRetained: true,
    };
    expect(shouldRetainProviderAuthRuntimeFence({ ...base, persistentRuntimeRetirementOwned: false })).toBe(true);
    expect(shouldRetainProviderAuthRuntimeFence({ ...base, persistentRuntimeRetirementOwned: true })).toBe(false);
  });
});

describe("partial provider-auth materialization containment", () => {
  test("carries the exact retry owner only when no active turn can finalize it", () => {
    const releaseContainment = async () => {};
    const error = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed, {
      releaseBlocked: true,
      releaseContainment,
    });
    expect(
      providerAuthMaterializationContainment({ activeTurnExists: false, errors: [null, error] })?.releaseContainment,
    ).toBe(releaseContainment);
    expect(providerAuthMaterializationContainment({ activeTurnExists: true, errors: [error] })).toBeNull();
    expect(
      providerAuthMaterializationContainment({ activeTurnExists: false, errors: [new Error("other")] }),
    ).toBeNull();
  });

  test("fails closed when a blocked legacy error omitted its callback", async () => {
    const containment = providerAuthMaterializationContainment({
      activeTurnExists: false,
      errors: [
        new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed, {
          releaseBlocked: true,
        }),
      ],
    });
    await expect(containment?.releaseContainment()).rejects.toThrow(
      "Provider credential containment callback is unavailable",
    );
  });
});

describe("host provider-auth containment", () => {
  test("retains the runtime fence across a failed exact-root retry and releases it after verified recovery", async () => {
    const events: string[] = [];
    let releaseAttempts = 0;
    const manager = createHostProviderAuthContainmentManager();
    manager.retain({
      releaseContainment: async () => {
        events.push("credential-root-retry");
        releaseAttempts += 1;
        if (releaseAttempts === 1) throw new Error("synthetic root still present");
        events.push("authority-and-account-release");
      },
      runtimeTurnLockLease: {
        release: async () => void events.push("runtime-fence-release"),
      } as never,
    });

    await expect(manager.recover()).rejects.toThrow("synthetic root still present");
    expect(events).toEqual(["credential-root-retry"]);

    await manager.recover();
    expect(events).toEqual([
      "credential-root-retry",
      "credential-root-retry",
      "authority-and-account-release",
      "runtime-fence-release",
    ]);
    await manager.recover();
    expect(events).toHaveLength(4);
  });
});

describe("provider auth release after exact runtime destruction", () => {
  test("retries only the runtime fence after containment already released", async () => {
    const order: string[] = [];
    let fenceAttempts = 0;
    const release = createProviderAuthDestroyedRelease({
      async releaseContainment() {
        order.push("containment");
      },
      async releaseRuntimeFence() {
        fenceAttempts += 1;
        order.push(`fence-${fenceAttempts}`);
        if (fenceAttempts === 1) throw new Error("runtime fence unavailable");
      },
    });

    await expect(Promise.all([release(), release()])).rejects.toThrow("runtime fence unavailable");
    expect(order).toEqual(["containment", "fence-1"]);
    await expect(release()).resolves.toBeUndefined();
    await expect(release()).resolves.toBeUndefined();
    expect(order).toEqual(["containment", "fence-1", "fence-2"]);
  });
});
