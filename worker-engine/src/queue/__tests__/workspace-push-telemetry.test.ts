import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnTimingMarks } from "@/agent/turn-timing.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { writeWorkspacePushProvenance } from "@/sandbox/workspace-push-provenance.ts";
import {
  dominantPushSkipReason,
  markWorkspaceSeedTelemetry,
  resolveWorkspacePushMode,
  resolveWorkspacePushTelemetry,
  resolveWorkspaceRuntimeReuse,
  type WorkspaceSeedTelemetrySource,
  workspaceRuntimeWasReused,
} from "../workspace-push-telemetry.ts";

const source = (over: Partial<WorkspaceSeedTelemetrySource> = {}): WorkspaceSeedTelemetrySource => ({
  completion: "completed",
  skipped: {},
  count: 0,
  bytes: 0,
  ...over,
});

describe("resolveWorkspacePushMode", () => {
  test("a sandbox that requires a canonical restore always restores", () => {
    // Restore wins even on a reused warm lease: this is exactly the slow turn
    // that production could not previously tell apart from a warm push.
    expect(resolveWorkspacePushMode({ restoreRequired: true, warmLeaseReused: true })).toBe("restore");
    expect(resolveWorkspacePushMode({ restoreRequired: true, warmLeaseReused: false })).toBe("restore");
  });

  test("separates a reused warm lease from a cold sandbox", () => {
    expect(resolveWorkspacePushMode({ restoreRequired: false, warmLeaseReused: true })).toBe("incremental");
    expect(resolveWorkspacePushMode({ restoreRequired: false, warmLeaseReused: false })).toBe("full");
  });
});

describe("workspaceRuntimeWasReused", () => {
  const sandbox = { isPersistent: true, runtimeSessionId: "session-1" };

  test("Vercel answers from the lease manager's reuse signal alone", () => {
    expect(workspaceRuntimeWasReused("vercel", sandbox, true, "session-1")).toBe(true);
    expect(workspaceRuntimeWasReused("vercel", sandbox, true, null)).toBe(true);
    expect(workspaceRuntimeWasReused("vercel", sandbox, false, "session-1")).toBe(false);
  });

  test("recognizes persistent runner lanes only after the same session was seeded", () => {
    expect(workspaceRuntimeWasReused("digitalocean", sandbox, false, "session-1")).toBe(true);
    expect(workspaceRuntimeWasReused(RUNTIME_PROVIDER_CLOUD_RUNNER, sandbox, false, "session-1")).toBe(true);
    expect(workspaceRuntimeWasReused("digitalocean", sandbox, false, null)).toBe(false);
    expect(workspaceRuntimeWasReused("digitalocean", { ...sandbox, runtimeSessionId: null }, false, "session-1")).toBe(
      false,
    );
  });

  test("host never reports runtime reuse", () => {
    expect(workspaceRuntimeWasReused("host", sandbox, true, "session-1")).toBe(false);
  });
});

describe("resolveWorkspaceRuntimeReuse", () => {
  test("reads provenance only for runner lanes", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "workspace-reuse-"));
    try {
      await writeWorkspacePushProvenance(
        workspace,
        { project: [], chatContext: [] },
        { name: "runner", runtimeSessionId: "session-1" },
      );
      await expect(
        resolveWorkspaceRuntimeReuse({
          runtimeBackendKind: "vercel",
          sandbox: { isPersistent: true, runtimeSessionId: "session-1" },
          vercelWarmLeaseReused: false,
          cwdPath: workspace,
          chatContextRoot: null,
        }),
      ).resolves.toBe(false);
      await expect(
        resolveWorkspaceRuntimeReuse({
          runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER,
          sandbox: { isPersistent: true, runtimeSessionId: "session-1" },
          vercelWarmLeaseReused: false,
          cwdPath: workspace,
          chatContextRoot: null,
        }),
      ).resolves.toBe(true);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("dominantPushSkipReason", () => {
  test("is null when nothing was skipped", () => {
    expect(dominantPushSkipReason({})).toBeNull();
    expect(dominantPushSkipReason(undefined)).toBeNull();
    expect(dominantPushSkipReason(null)).toBeNull();
  });

  test("reports the highest-count reason", () => {
    expect(dominantPushSkipReason({ digest_match: 3, transfer_failed: 11, oversized: 2 })).toBe("transfer_failed");
  });

  test("resolves ties on the smaller key so insertion order cannot change the answer", () => {
    expect(dominantPushSkipReason({ oversized: 4, digest_match: 4 })).toBe("digest_match");
    expect(dominantPushSkipReason({ digest_match: 4, oversized: 4 })).toBe("digest_match");
  });

  test("ignores non-positive and non-finite counters", () => {
    expect(dominantPushSkipReason({ oversized: 0, read_failed: 0 })).toBeNull();
    expect(dominantPushSkipReason({ oversized: Number.NaN, read_failed: 1 })).toBe("read_failed");
  });
});

describe("resolveWorkspacePushTelemetry", () => {
  test("carries a completed seed's verdict and null skip reason", () => {
    expect(resolveWorkspacePushTelemetry("incremental", source())).toEqual({
      mode: "incremental",
      completion: "completed",
      skipReason: null,
    });
  });

  test("carries an incomplete seed's verdict and dominant skip reason", () => {
    expect(
      resolveWorkspacePushTelemetry("restore", source({ completion: "incomplete", skipped: { transfer_failed: 1 } })),
    ).toEqual({ mode: "restore", completion: "incomplete", skipReason: "transfer_failed" });
  });

  test("carries the drive_match wire value for a verified cold-cache skip", () => {
    expect(resolveWorkspacePushTelemetry("restore", { completion: "completed", skipped: { drive_match: 2 } })).toEqual({
      mode: "restore",
      completion: "completed",
      skipReason: "drive_match",
    });
  });

  test("a seed that produced no result reads as incomplete, never as completed", () => {
    // pushWorkspaceToSandbox/restorePersistentWorkspaceToSandbox failures are
    // swallowed into a null result by the worker. Reporting that as anything
    // other than incomplete would hide the restore-failure loop.
    expect(resolveWorkspacePushTelemetry("restore", null)).toEqual({
      mode: "restore",
      completion: "incomplete",
      skipReason: null,
    });
  });
});

describe("markWorkspaceSeedTelemetry", () => {
  test("writes the seed's whole description, not only its verdict", () => {
    const marks = createTurnTimingMarks();

    markWorkspaceSeedTelemetry(marks, {
      mode: "restore",
      seeded: source({ completion: "incomplete", skipped: { oversized: 2 }, count: 9, bytes: 1_024 }),
      durationMs: 4_152,
    });

    expect(marks.toLifecycleMetadata()).toEqual({
      workspace_push_ms: 4_152,
      workspace_push_files: 9,
      workspace_push_bytes: 1_024,
      workspace_push_mode: "restore",
      workspace_push_completion: "incomplete",
      workspace_push_skip_reason: "oversized",
    });
  });

  test("marks a clean seed with an explicit null skip reason", () => {
    const marks = createTurnTimingMarks();

    markWorkspaceSeedTelemetry(marks, { mode: "full", seeded: source() });

    expect(marks.toLifecycleMetadata()).toEqual({
      workspace_push_files: 0,
      workspace_push_bytes: 0,
      workspace_push_mode: "full",
      workspace_push_completion: "completed",
      workspace_push_skip_reason: null,
    });
  });

  test("a second seed replaces every mark the first one wrote", () => {
    // A turn that seeds, loses the sandbox and recovers must not report any part
    // of the dead seed. Owning the full set here is what makes that atomic.
    const marks = createTurnTimingMarks();

    markWorkspaceSeedTelemetry(marks, {
      mode: "incremental",
      seeded: source({ count: 4, bytes: 40 }),
      durationMs: 10,
    });
    markWorkspaceSeedTelemetry(marks, {
      mode: "restore",
      seeded: source({ count: 120, bytes: 505_816 }),
      durationMs: 4_152,
    });

    expect(marks.toLifecycleMetadata()).toEqual({
      workspace_push_ms: 4_152,
      workspace_push_files: 120,
      workspace_push_bytes: 505_816,
      workspace_push_mode: "restore",
      workspace_push_completion: "completed",
      workspace_push_skip_reason: null,
    });
  });

  test("a seed that returned nothing still records its mode and leaves size unstated", () => {
    const marks = createTurnTimingMarks();

    markWorkspaceSeedTelemetry(marks, { mode: "full", seeded: null, durationMs: 12 });

    expect(marks.toLifecycleMetadata()).toEqual({
      workspace_push_ms: 12,
      workspace_push_mode: "full",
      workspace_push_completion: "incomplete",
      workspace_push_skip_reason: null,
    });
  });
});
