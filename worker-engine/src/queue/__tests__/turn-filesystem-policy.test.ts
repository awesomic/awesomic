import { describe, expect, test } from "bun:test";
import {
  RUNNER_FILESYSTEM_EXTENDED_READ_EXECUTE_ROOTS,
  RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
  RUNNER_FILESYSTEM_SYSTEM_CONFIG_READ_ROOTS,
} from "@/runtime/runner-filesystem-policy.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { initialTurnFilesystemPolicy } from "../turn-filesystem-policy.ts";

const base = {
  runtimeRoot: "/workspace",
  workspaceModelEnabled: true,
  taskId: "77777777-7777-4777-8777-777777777777",
  sessionId: "33333333-3333-4333-8333-333333333333",
  projectId: "11111111-1111-4111-8111-111111111111",
  runnerVersion: null,
  cwdPath: "/host/project",
  chatContextRoot: "/host/context/chat-a",
};

describe("runner turn read roots", () => {
  test("v23 adds the named /etc system config files, never /etc or /proc", () => {
    for (const runtimeBackendKind of ["digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER] as const) {
      const policy = initialTurnFilesystemPolicy({ ...base, runtimeBackendKind, runnerVersion: "runner-daemon-v23" });
      expect(policy.runtimeReadExecuteRoots).toEqual([
        ...RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
        ...RUNNER_FILESYSTEM_EXTENDED_READ_EXECUTE_ROOTS,
        ...RUNNER_FILESYSTEM_SYSTEM_CONFIG_READ_ROOTS,
      ]);
      expect(policy.runtimeReadExecuteRoots).not.toContain("/etc");
      expect(policy.runtimeReadExecuteRoots).not.toContain("/proc");
    }
    // A v22 daemon refuses roots it does not know, so it keeps the v14 set.
    expect(
      initialTurnFilesystemPolicy({
        ...base,
        runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER,
        runnerVersion: "runner-daemon-v22",
      }).runtimeReadExecuteRoots,
    ).toEqual([...RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS, ...RUNNER_FILESYSTEM_EXTENDED_READ_EXECUTE_ROOTS]);
  });

  test("v14 gets the exact extended root set", () => {
    for (const runtimeBackendKind of ["digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER] as const) {
      const policy = initialTurnFilesystemPolicy({
        ...base,
        runtimeBackendKind,
        runnerVersion: "runner-daemon-v14",
      });
      expect(policy.runtimeReadExecuteRoots).toEqual([
        ...RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS,
        ...RUNNER_FILESYSTEM_EXTENDED_READ_EXECUTE_ROOTS,
      ]);
    }
  });

  test("older, unknown, and non-runner runtimes keep the base roots", () => {
    for (const input of [
      { runtimeBackendKind: "digitalocean" as const, runnerVersion: "runner-daemon-v13" },
      { runtimeBackendKind: "digitalocean" as const, runnerVersion: null },
      { runtimeBackendKind: "vercel" as const, runnerVersion: null },
    ]) {
      const policy = initialTurnFilesystemPolicy({ ...base, ...input });
      expect(policy.runtimeReadExecuteRoots).toEqual([...RUNNER_FILESYSTEM_RUNTIME_READ_EXECUTE_ROOTS]);
    }
  });
});
