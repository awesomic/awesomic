import { describe, expect, test } from "bun:test";
import { createTurnTimingMarks } from "@/agent/turn-timing.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { CapabilitiesSeedResult } from "@/sandbox/capabilities-seed.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import { admitRecoveredSandboxWorkspace } from "../sandbox-recovery-admission.ts";

const sandbox = { workspaceRestoreRequired: false } as SandboxHandle;

const bridgeResult: WorkspaceBridgeResult = {
  completion: "completed",
  count: 0,
  bytes: 0,
  deleted: 0,
  changedPaths: [],
  deletedPaths: [],
  skipped: {},
  failedPaths: [],
};

function capabilityResult(overrides: Partial<CapabilitiesSeedResult> = {}): CapabilitiesSeedResult {
  return {
    seeded: true,
    count: 1,
    bytes: 1,
    skipped: {},
    staticCapabilitiesComplete: true,
    savedSkillCatalogDelivered: true,
    savedSkillCatalogFileCount: 1,
    ...overrides,
  };
}

function admission(
  overrides: {
    includeSavedSkillCatalog?: boolean;
    suppressCapabilitySeed?: boolean;
    seedCapabilities?: () => Promise<CapabilitiesSeedResult>;
    pushWorkspace?: () => Promise<WorkspaceBridgeResult>;
  } = {},
) {
  return admitRecoveredSandboxWorkspace({
    sandbox,
    workspaceDir: "/workspace",
    provider: "codex",
    chatContextRoot: null,
    filesystemPolicy: null,
    includeSavedSkillCatalog: overrides.includeSavedSkillCatalog,
    ...(overrides.suppressCapabilitySeed ? { suppressCapabilitySeed: true } : {}),
    marks: createTurnTimingMarks(),
    seedCapabilities: (overrides.seedCapabilities ?? (async () => capabilityResult())) as never,
    seedDependencies: {
      pushWorkspace: (overrides.pushWorkspace ?? (async () => bridgeResult)) as never,
    },
  });
}

describe("admitRecoveredSandboxWorkspace", () => {
  test("starts capability seeding only after the recovery workspace push finishes", async () => {
    const order: string[] = [];
    let releasePush: () => void = () => {};
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    const admitted = admission({
      pushWorkspace: async () => {
        order.push("push started");
        await pushGate;
        order.push("push finished");
        return bridgeResult;
      },
      seedCapabilities: async () => {
        order.push("seed started");
        return capabilityResult();
      },
    });

    await Bun.sleep(5);
    releasePush();
    await admitted;
    expect(order).toEqual(["push started", "push finished", "seed started"]);
  });

  test("rejects incomplete static capability restoration even without skip markers", async () => {
    await expect(
      admission({
        seedCapabilities: async () => capabilityResult({ staticCapabilitiesComplete: false, skipped: {} }),
      }),
    ).rejects.toMatchObject({
      name: "AgentFilesystemConfinementUnavailableError",
    });
  });

  test("rejects a required saved catalog without exact delivery proof", async () => {
    await expect(
      admission({
        includeSavedSkillCatalog: true,
        seedCapabilities: async () =>
          capabilityResult({
            savedSkillCatalogDelivered: false,
            savedSkillCatalogFileCount: 0,
          }),
      }),
    ).rejects.toMatchObject({
      name: "AgentFilesystemConfinementUnavailableError",
    });
  });

  test("admits completed static and catalog bytes despite a non-authoritative marker failure", async () => {
    const result = await admission({
      includeSavedSkillCatalog: true,
      seedCapabilities: async () => capabilityResult({ skipped: { marker_failed: 1 } }),
    });

    expect(result).toEqual(bridgeResult);
  });

  test("engine=thin suppresses the classic seed on recovery and admits the push", async () => {
    let seedCalled = false;
    const result = await admission({
      suppressCapabilitySeed: true,
      seedCapabilities: async () => {
        seedCalled = true;
        return capabilityResult();
      },
    });

    expect(seedCalled).toBe(false);
    expect(result).toEqual(bridgeResult);
  });

  test("awaits the workspace push before a capability cleanup error escapes", async () => {
    let resolvePush!: (value: WorkspaceBridgeResult) => void;
    const push = new Promise<WorkspaceBridgeResult>((resolve) => {
      resolvePush = resolve;
    });
    let rejected = false;
    const result = admission({
      seedCapabilities: async () => {
        throw new Error("cleanup failed");
      },
      pushWorkspace: async () => push,
    }).catch((error) => {
      rejected = true;
      throw error;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(rejected).toBe(false);
    resolvePush(bridgeResult);
    await expect(result).rejects.toThrow("cleanup failed");
  });
});
