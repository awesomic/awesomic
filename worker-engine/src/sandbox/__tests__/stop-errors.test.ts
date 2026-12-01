import { describe, expect, test } from "bun:test";
import {
  isFailClosedSandboxStopError,
  SandboxStopLifecycleTimeoutError,
  SandboxStopSessionMismatchError,
} from "../stop-errors.ts";

describe("sandbox stop failure boundary", () => {
  test("keeps identity and lifecycle-budget failures fail-closed", () => {
    expect(isFailClosedSandboxStopError(new SandboxStopSessionMismatchError("session changed"))).toBe(true);
    expect(isFailClosedSandboxStopError(new SandboxStopLifecycleTimeoutError("stop timed out"))).toBe(true);
  });

  test("does not trust generic or name-spoofed teardown errors", () => {
    const spoofed = new Error("generic teardown failed");
    spoofed.name = "SandboxStopLifecycleTimeoutError";

    expect(isFailClosedSandboxStopError(spoofed)).toBe(false);
    expect(isFailClosedSandboxStopError(new Error("provider unavailable"))).toBe(false);
    expect(isFailClosedSandboxStopError(null)).toBe(false);
  });
});
