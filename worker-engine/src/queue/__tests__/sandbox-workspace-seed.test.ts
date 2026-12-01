import { describe, expect, test } from "bun:test";
import { createTurnTimingMarks } from "@/agent/turn-timing.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import { projectVmName } from "@/sandbox/project-vm-name.ts";
import { startSandboxWorkspaceSeed } from "../sandbox-workspace-seed.ts";

const SLOW_MS = 60;

const bridgeResult = (over: Partial<WorkspaceBridgeResult> = {}): WorkspaceBridgeResult =>
  ({
    completion: "completed",
    count: 3,
    bytes: 300,
    deleted: 0,
    changedPaths: [],
    deletedPaths: [],
    failedPaths: [],
    skipped: {},
    ...over,
  }) as WorkspaceBridgeResult;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sandbox = {} as SandboxHandle;

describe("startSandboxWorkspaceSeed", () => {
  test("a restore-required sandbox restores and reports the restore", async () => {
    const marks = createTurnTimingMarks();
    let pushed = 0;

    const result = await startSandboxWorkspaceSeed({
      sandbox,
      workspaceDir: "/workspace",
      options: {},
      restoreRequired: true,
      warmLeaseReused: true,
      marks,
      dependencies: {
        restorePersistentWorkspace: async () => bridgeResult({ count: 120, bytes: 505_816 }),
        pushWorkspace: async () => {
          pushed++;
          return bridgeResult();
        },
      },
    });

    expect(result.count).toBe(120);
    expect(pushed).toBe(0);
    expect(marks.toLifecycleMetadata()).toMatchObject({
      workspace_push_mode: "restore",
      workspace_push_completion: "completed",
      workspace_push_files: 120,
      workspace_push_bytes: 505_816,
    });
  });

  test("a project VM never restores into its Drive, even when the restore tag is incomplete", async () => {
    const marks = createTurnTimingMarks();
    let restored = 0;
    let pushed = 0;
    await startSandboxWorkspaceSeed({
      sandbox: { name: projectVmName("123e4567-e89b-42d3-a456-426614174000"), freshSession: true } as SandboxHandle,
      workspaceDir: "/workspace",
      options: {},
      restoreRequired: true,
      warmLeaseReused: false,
      marks,
      dependencies: {
        restorePersistentWorkspace: async () => {
          restored++;
          return bridgeResult();
        },
        pushWorkspace: async () => {
          pushed++;
          return bridgeResult({ count: 0 });
        },
      },
    });
    expect({ restored, pushed }).toEqual({ restored: 0, pushed: 1 });
    expect(marks.toLifecycleMetadata()).toMatchObject({ workspace_push_mode: "full" });
  });

  test("a reused warm lease pushes incrementally and says so to the bridge", async () => {
    const marks = createTurnTimingMarks();
    let sawIncremental: boolean | undefined;

    await startSandboxWorkspaceSeed({
      sandbox,
      workspaceDir: "/workspace",
      options: { chatContextRoot: "/ctx" },
      restoreRequired: false,
      warmLeaseReused: true,
      marks,
      dependencies: {
        pushWorkspace: async (_sb, _dir, opts) => {
          sawIncremental = opts?.incremental;
          expect(opts?.chatContextRoot).toBe("/ctx");
          return bridgeResult();
        },
      },
    });

    expect(sawIncremental).toBe(true);
    expect(marks.toLifecycleMetadata()).toMatchObject({ workspace_push_mode: "incremental" });
  });

  test("a fresh drive-backed session restores even when its persisted tag says complete", async () => {
    const marks = createTurnTimingMarks();
    let restored = 0;
    let markedSeeded = 0;
    await startSandboxWorkspaceSeed({
      sandbox: {
        freshSession: true,
        projectDriveName: "proj-123e4567-e89b-12d3-a456-426614174000",
        projectDriveMode: "read-write",
        markWorkspaceSeeded: () => markedSeeded++,
      } as unknown as SandboxHandle,
      workspaceDir: "/workspace",
      options: {},
      restoreRequired: false,
      warmLeaseReused: false,
      marks,
      dependencies: {
        restorePersistentWorkspace: async () => {
          restored++;
          return bridgeResult({ skipped: { drive_match: 2 } });
        },
      },
    });
    expect(restored).toBe(1);
    expect(markedSeeded).toBe(1);
    expect(marks.toLifecycleMetadata()).toMatchObject({
      workspace_push_mode: "restore",
      workspace_push_skip_reason: "drive_match",
    });
  });

  test("a live re-adopted drive session keeps the ordinary warm path", async () => {
    const marks = createTurnTimingMarks();
    let pushed = 0;
    await startSandboxWorkspaceSeed({
      sandbox: {
        freshSession: false,
        projectDriveName: "proj-123e4567-e89b-12d3-a456-426614174000",
        projectDriveMode: "read-write",
      } as SandboxHandle,
      workspaceDir: "/workspace",
      options: {},
      restoreRequired: false,
      warmLeaseReused: true,
      marks,
      dependencies: {
        pushWorkspace: async () => {
          pushed++;
          return bridgeResult();
        },
      },
    });
    expect(pushed).toBe(1);
    expect(marks.toLifecycleMetadata()).toMatchObject({ workspace_push_mode: "incremental" });
  });

  test("the duration measures the seed alone, not a slower concurrent capability seed", async () => {
    // The caller seeds capabilities in the same Promise.all. Timing that instead
    // of the seed bills capability work to transfer whenever it finishes last —
    // inflating the exact number the mode-by-mode throughput slice reads.
    const marks = createTurnTimingMarks();

    const [, seeded] = await Promise.all([
      sleep(SLOW_MS * 3),
      startSandboxWorkspaceSeed({
        sandbox,
        workspaceDir: "/workspace",
        options: {},
        restoreRequired: true,
        warmLeaseReused: false,
        marks,
        dependencies: { restorePersistentWorkspace: async () => bridgeResult() },
      }),
    ]);

    expect(seeded.completion).toBe("completed");
    const pushMs = marks.toLifecycleMetadata().workspace_push_ms as number;
    expect(pushMs).toBeLessThan(SLOW_MS * 3);
  });

  test("a seed that rejects still reports its mode and duration before the error escapes", async () => {
    // The caller owns the failure policy, but an unmarked failure is
    // indistinguishable from a turn that never seeded.
    const marks = createTurnTimingMarks();

    const failure = startSandboxWorkspaceSeed({
      sandbox,
      workspaceDir: "/workspace",
      options: {},
      restoreRequired: true,
      warmLeaseReused: false,
      marks,
      dependencies: {
        restorePersistentWorkspace: async () => {
          await sleep(SLOW_MS);
          throw new Error("sandbox gone");
        },
      },
    });

    await expect(failure).rejects.toThrow("sandbox gone");
    expect(marks.toLifecycleMetadata()).toMatchObject({
      workspace_push_mode: "restore",
      workspace_push_completion: "incomplete",
      workspace_push_skip_reason: null,
    });
    expect(marks.toLifecycleMetadata().workspace_push_ms as number).toBeGreaterThanOrEqual(SLOW_MS);
  });

  test("a failed fresh-session seed consumes prefill authority before work starts", async () => {
    const marks = createTurnTimingMarks();
    let freshSession = true;
    let consumed = 0;
    let sawImmutableEligibility = false;
    const freshSandbox = {
      get freshSession() {
        return freshSession;
      },
      projectDriveName: "proj-123e4567-e89b-12d3-a456-426614174000",
      projectDriveMode: "read-write",
      markWorkspaceSeeded() {
        consumed += 1;
        freshSession = false;
      },
    } as unknown as SandboxHandle;
    const failure = startSandboxWorkspaceSeed({
      sandbox: freshSandbox,
      workspaceDir: "/workspace",
      options: {},
      restoreRequired: false,
      warmLeaseReused: false,
      marks,
      dependencies: {
        restorePersistentWorkspace: async (_sandbox, _workspace, options) => {
          sawImmutableEligibility = options?.drivePrefillEligible === true;
          throw new Error("seed failed");
        },
      },
    });
    expect(consumed).toBe(1);
    expect(freshSession).toBe(false);
    await expect(failure).rejects.toThrow("seed failed");
    expect(sawImmutableEligibility).toBe(true);
  });
});
