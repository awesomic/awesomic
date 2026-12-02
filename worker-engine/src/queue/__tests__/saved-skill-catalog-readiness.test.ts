import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishTestChatContext } from "../../agent/__tests__/chat-context-fixture.ts";
import { createTurnTimingMarks } from "../../agent/turn-timing.ts";
import { AgentFilesystemConfinementUnavailableError } from "../../runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "../../sandbox/backend.ts";
import { WorkspaceBridgeContextIncompleteError } from "../../sandbox/bridge-diagnosis.ts";
import type { CapabilitiesSeedResult } from "../../sandbox/capabilities-seed.ts";
import type { WorkspaceBridgeResult } from "../../sandbox/file-bridge.ts";
import {
  admitInitialSavedSkillSandbox,
  savedSkillCatalogStatusAfterSandboxSeed,
} from "../saved-skill-catalog-readiness.ts";

const COMPLETE_CAPABILITIES: CapabilitiesSeedResult = {
  seeded: true,
  count: 1,
  bytes: 1,
  skipped: {},
  staticCapabilitiesComplete: true,
  savedSkillCatalogDelivered: true,
  savedSkillCatalogFileCount: 1,
};

const COMPLETE_PUSH: WorkspaceBridgeResult = {
  completion: "completed",
  count: 1,
  bytes: 1,
  deleted: 0,
  changedPaths: [],
  deletedPaths: [],
  skipped: {},
  failedPaths: [],
};

function admissionInput(
  overrides: {
    seedCapabilities?: () => Promise<CapabilitiesSeedResult>;
    pushWorkspace?: () => Promise<WorkspaceBridgeResult>;
    onCapabilityAdmissionFailure?: (error: unknown) => Promise<void>;
  } = {},
) {
  return {
    sandbox: {} as never,
    workspaceDir: "/workspace",
    provider: "claude" as const,
    chatContextRoot: null,
    filesystemPolicy: null,
    savedSkillCatalogStatus: "ready" as const,
    includeSavedSkillCatalog: true,
    restoreRequired: false,
    warmLeaseReused: false,
    marks: createTurnTimingMarks(),
    seedCapabilities: overrides.seedCapabilities ?? (async () => COMPLETE_CAPABILITIES),
    seedDependencies: {
      pushWorkspace: overrides.pushWorkspace ?? (async () => COMPLETE_PUSH),
    },
    ...(overrides.onCapabilityAdmissionFailure
      ? { onCapabilityAdmissionFailure: overrides.onCapabilityAdmissionFailure }
      : {}),
  };
}

describe("savedSkillCatalogStatusAfterSandboxSeed", () => {
  test("keeps ready for a complete digest-match no-op", () => {
    expect(
      savedSkillCatalogStatusAfterSandboxSeed("ready", {
        seeded: false,
        count: 0,
        bytes: 0,
        skipped: {},
        staticCapabilitiesComplete: true,
        savedSkillCatalogDelivered: true,
        savedSkillCatalogFileCount: 1,
      }),
    ).toBe("ready");
  });

  test.each([
    "file_count_cap",
    "entry_count_cap",
    "directory_depth_cap",
    "oversized",
    "read_failed",
    "transfer_failed",
    "marker_failed",
  ])("downgrades ready after %s", (reason) => {
    expect(
      savedSkillCatalogStatusAfterSandboxSeed("ready", {
        seeded: true,
        count: 1,
        bytes: 1,
        skipped: { [reason]: 1 },
        staticCapabilitiesComplete: reason === "marker_failed",
        savedSkillCatalogDelivered: false,
        savedSkillCatalogFileCount: 0,
      }),
    ).toBe("unavailable");
  });

  test("downgrades ready when seeding threw", () => {
    expect(savedSkillCatalogStatusAfterSandboxSeed("ready", null)).toBe("unavailable");
  });

  test("downgrades ready when exact catalog delivery was not proven", () => {
    expect(
      savedSkillCatalogStatusAfterSandboxSeed("ready", {
        seeded: true,
        count: 1,
        bytes: 1,
        skipped: {},
        staticCapabilitiesComplete: true,
        savedSkillCatalogDelivered: false,
        savedSkillCatalogFileCount: 0,
      }),
    ).toBe("unavailable");
  });

  test("does not promote an unavailable or absent host catalog", () => {
    const complete = {
      seeded: true,
      count: 1,
      bytes: 1,
      skipped: {},
      staticCapabilitiesComplete: true,
      savedSkillCatalogDelivered: true,
      savedSkillCatalogFileCount: 1,
    };
    expect(savedSkillCatalogStatusAfterSandboxSeed("unavailable", complete)).toBe("unavailable");
    expect(savedSkillCatalogStatusAfterSandboxSeed(undefined, complete)).toBeUndefined();
  });
});

describe("admitInitialSavedSkillSandbox", () => {
  test("the capability seed starts only after the workspace push finished: both write the chat's provider trees", async () => {
    // The push can write provider Skill trees while the seed clears the same
    // trees; overlapping them makes the clear fail or leave stale entries.
    const order: string[] = [];
    let releasePush: () => void = () => {};
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    const admitted = admitInitialSavedSkillSandbox(
      admissionInput({
        pushWorkspace: async () => {
          order.push("push started");
          await pushGate;
          order.push("push finished");
          return COMPLETE_PUSH;
        },
        seedCapabilities: async () => {
          order.push("seed started");
          return COMPLETE_CAPABILITIES;
        },
      }),
    );
    await Bun.sleep(5);
    releasePush();
    await admitted;
    expect(order).toEqual(["push started", "push finished", "seed started"]);
  });

  test("returns workspace and prompt readiness only after both seeds pass admission", async () => {
    const admitted = await admitInitialSavedSkillSandbox(admissionInput());

    expect(admitted).toEqual({
      pushed: COMPLETE_PUSH,
      seeded: COMPLETE_CAPABILITIES,
      savedSkillCatalogStatus: "ready",
    });
  });

  test("fences incomplete static capabilities before returning workspace state", async () => {
    const admissionErrors: unknown[] = [];
    const promise = admitInitialSavedSkillSandbox(
      admissionInput({
        seedCapabilities: async () => ({
          ...COMPLETE_CAPABILITIES,
          staticCapabilitiesComplete: false,
          savedSkillCatalogDelivered: false,
        }),
        onCapabilityAdmissionFailure: async (error) => {
          admissionErrors.push(error);
        },
      }),
    );

    await expect(promise).rejects.toBeInstanceOf(AgentFilesystemConfinementUnavailableError);
    expect(admissionErrors).toHaveLength(1);
  });

  test("engine=thin suppresses the classic capability seed but still admits the workspace push", async () => {
    let seedCalled = false;
    const admitted = await admitInitialSavedSkillSandbox({
      ...admissionInput({
        seedCapabilities: async () => {
          seedCalled = true;
          return COMPLETE_CAPABILITIES;
        },
      }),
      suppressCapabilitySeed: true,
      includeSavedSkillCatalog: false,
      savedSkillCatalogStatus: undefined,
    });

    // The classic seed never ran — a thin turn seeds its own expert tree later.
    expect(seedCalled).toBe(false);
    // Admission still succeeds: the workspace push landed, no catalog advertised.
    expect(admitted.pushed).toEqual(COMPLETE_PUSH);
    expect(admitted.seeded.staticCapabilitiesComplete).toBe(true);
    expect(admitted.seeded.count).toBe(0);
    expect(admitted.savedSkillCatalogStatus).toBeUndefined();
  });

  test("a push that cannot remove a provider login store from the sandbox fails admission", async () => {
    const artifacts = await mkdtemp(join(tmpdir(), "admission-login-store-"));
    const workspaceDir = join(artifacts, "projects", "10000000-0000-4000-8000-000000000001");
    await mkdir(workspaceDir, { recursive: true });
    const chatContextRoot = await publishTestChatContext(workspaceDir, "chat-a");
    const commands: string[][] = [];
    const sandbox = {
      name: "admission-login-store",
      workspaceRoot: "/vercel/sandbox",
      runtimeSessionId: "admission-session",
      isPersistent: false,
      readFile: async () => null,
      writeFile: async () => {},
      removeFile: async () => {},
      exists: async () => false,
      mkdir: async () => {},
      runCommand: async (_cmd: string, args: string[]) => {
        commands.push(args);
        return { exitCode: args.includes("provider-credential-store-cleanup") ? 1 : 0, stdout: "", stderr: "" };
      },
    } as unknown as SandboxHandle;
    let contextIncomplete: unknown = null;

    try {
      // The real workspace push (no injected `pushWorkspace`), so admission sees
      // exactly what the bridge throws when the sandbox cleanup fails.
      const promise = admitInitialSavedSkillSandbox({
        ...admissionInput(),
        sandbox,
        workspaceDir,
        chatContextRoot,
        seedDependencies: {},
        onWorkspaceContextIncomplete: async (error: unknown) => {
          contextIncomplete = error;
        },
      });

      await expect(promise).rejects.toBeInstanceOf(WorkspaceBridgeContextIncompleteError);
      expect(contextIncomplete).toBeInstanceOf(WorkspaceBridgeContextIncompleteError);
      expect(commands.some((args) => args.includes("provider-credential-store-cleanup"))).toBe(true);
    } finally {
      await rm(dirname(dirname(workspaceDir)), { recursive: true, force: true });
    }
  });

  test("preserves workspace rejection priority after capability cleanup also fails", async () => {
    const workspaceError = new WorkspaceBridgeContextIncompleteError("push");
    const capabilityError = new Error("capability cleanup failed");
    let fenced = false;

    const promise = admitInitialSavedSkillSandbox(
      admissionInput({
        pushWorkspace: async () => {
          throw workspaceError;
        },
        seedCapabilities: async () => {
          throw capabilityError;
        },
        onCapabilityAdmissionFailure: async () => {
          fenced = true;
        },
      }),
    );

    await expect(promise).rejects.toBe(workspaceError);
    expect(fenced).toBe(true);
  });
});
