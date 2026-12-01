import { describe, expect, test } from "bun:test";
import { decideAppRuntimeStart } from "@/api/lib/app-runtime-start-settlement.ts";

const session = "11111111-2222-3333-8444-555555555555";
const other = "22222222-3333-4444-8555-666666666666";
const command = "bun run dev";

describe("decideAppRuntimeStart", () => {
  test("start: no live process", () => {
    expect(
      decideAppRuntimeStart({
        currentProcessRunning: false,
        runningCommand: null,
        configuredCommand: command,
        localOwnerSessionId: null,
        requestingSessionId: session,
      }),
    ).toBe("start");
  });

  test("already-running: same session reuses the live current command", () => {
    expect(
      decideAppRuntimeStart({
        currentProcessRunning: true,
        runningCommand: command,
        configuredCommand: command,
        localOwnerSessionId: session,
        requestingSessionId: session,
      }),
    ).toBe("reuse");
  });

  test("restart from another session replaces the shared task process", () => {
    expect(
      decideAppRuntimeStart({
        currentProcessRunning: true,
        runningCommand: command,
        configuredCommand: command,
        localOwnerSessionId: session,
        requestingSessionId: other,
      }),
    ).toBe("replace");
  });

  test("stale-command: live process running an old command is replaced", () => {
    expect(
      decideAppRuntimeStart({
        currentProcessRunning: true,
        runningCommand: "python -m http.server 5123",
        configuredCommand: command,
        localOwnerSessionId: session,
        requestingSessionId: session,
      }),
    ).toBe("replace");
  });

  test("fresh worker: no local owner replaces so another session cannot steal a live process by reuse", () => {
    expect(
      decideAppRuntimeStart({
        currentProcessRunning: true,
        runningCommand: null,
        configuredCommand: command,
        localOwnerSessionId: null,
        requestingSessionId: session,
      }),
    ).toBe("replace");
  });
});
