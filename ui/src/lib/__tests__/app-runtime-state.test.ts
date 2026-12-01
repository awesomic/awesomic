import { describe, expect, test } from "bun:test";
import type { AgentDevServerStatus } from "@/api/agent-dev-server";
import { appRuntimePresentationState, shouldRefetchAppRuntimeStatus } from "../app-runtime-state";

function status(
  state: AgentDevServerStatus["state"],
  phaseState?: "running" | "passed" | "failed",
): AgentDevServerStatus {
  return {
    sessionId: "session",
    state,
    config: {
      installCommand: null,
      setupCommands: [],
      devCommand: "bun run dev",
      services: [],
      verifyCommands: [],
      port: 3000,
      host: "127.0.0.1",
      healthPath: "/",
      previewPath: "/",
      url: "http://127.0.0.1:3000/",
    },
    command: "bun run dev",
    installCommand: null,
    devServerProcessId: null,
    phaseResults: phaseState
      ? [
          {
            kind: "install",
            name: "install",
            state: phaseState,
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: null,
            exitCode: null,
          },
        ]
      : [],
    cwdPath: "/tmp",
    url: "http://127.0.0.1:3000/",
    publicUrl: undefined,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    signalCode: null,
    logs: [],
  };
}

describe("appRuntimePresentationState", () => {
  test("maps the six App panel states without treating a stopped runtime as loading", () => {
    expect(appRuntimePresentationState(null, false)).toBe("detecting");
    expect(appRuntimePresentationState(status("stopped"), true)).toBe("stopped");
    expect(appRuntimePresentationState(status("running"), true)).toBe("running");
    expect(appRuntimePresentationState(status("stopped", "running"), false)).toBe("setting_up");
    expect(appRuntimePresentationState(status("running"), false)).toBe("running");
    expect(appRuntimePresentationState(status("exited"), false)).toBe("failed");
    expect(appRuntimePresentationState(status("stopped"), false)).toBe("stopped");
  });

  test("reports an honest unavailable outcome instead of an eternal detecting spinner", () => {
    // A status fetch that keeps failing (control plane unreachable, runtime
    // never provisioned for this session) must not present as "still
    // checking" forever — that reads as a stuck/dead Start button.
    expect(appRuntimePresentationState(null, false, true)).toBe("unavailable");
    expect(appRuntimePresentationState(null, true, true)).toBe("unavailable");
    // A transient in-flight fetch with no error yet is still "detecting".
    expect(appRuntimePresentationState(null, true, false)).toBe("detecting");
    // Once a status lands, a stale prior error no longer applies.
    expect(appRuntimePresentationState(status("stopped"), false, true)).toBe("stopped");
  });

  test("uses a live-status revision as a one-shot REST invalidator instead of polling", () => {
    expect(shouldRefetchAppRuntimeStatus(null, "session", 0)).toBe("session:0");
    expect(shouldRefetchAppRuntimeStatus("session:0", "session", 0)).toBeNull();
    expect(shouldRefetchAppRuntimeStatus("session:0", "session", 1)).toBe("session:1");
    expect(shouldRefetchAppRuntimeStatus("session:1", null, 2)).toBeNull();
  });
});
