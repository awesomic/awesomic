import { describe, expect, test } from "bun:test";
import { BROWSER_IDLE_CLOSE_MS } from "@/shared/browser-contract.ts";
import { CdpCommandError } from "../errors.ts";
import { occupiedSlots, shouldIdleClose, startFailure } from "../host.ts";

const NOW = 10_000_000;
const IDLE = NOW - BROWSER_IDLE_CLOSE_MS;

describe("idle close", () => {
  test("closes only when unwatched, idle long enough, and pulled after the last use", () => {
    expect(shouldIdleClose({ watched: false, lastActivityAt: IDLE, lastExportAt: IDLE + 1 }, NOW)).toBe(true);
  });

  test("a watched browser never closes", () => {
    expect(shouldIdleClose({ watched: true, lastActivityAt: IDLE, lastExportAt: IDLE + 1 }, NOW)).toBe(false);
  });

  test("recent use keeps it open", () => {
    expect(shouldIdleClose({ watched: false, lastActivityAt: IDLE + 1, lastExportAt: IDLE + 2 }, NOW)).toBe(false);
  });

  test("state the worker has not pulled since the last use keeps it open", () => {
    expect(shouldIdleClose({ watched: false, lastActivityAt: IDLE, lastExportAt: IDLE }, NOW)).toBe(false);
    expect(shouldIdleClose({ watched: false, lastActivityAt: IDLE, lastExportAt: 0 }, NOW)).toBe(false);
  });
});

describe("capacity", () => {
  test("a person whose browser is starting and already registered counts once", () => {
    expect(occupiedSlots(["a", "b", "c"], ["b", "c"])).toBe(3);
    expect(occupiedSlots(["a"], ["b"])).toBe(2);
    expect(occupiedSlots([], [])).toBe(0);
  });
});

describe("start failure log line", () => {
  test("names the refused CDP method and code, never Chrome's message", () => {
    expect(startFailure(new CdpCommandError("Target.attachToTarget", -32000, "https://secret.example/"))).toBe(
      "CdpCommandError Target.attachToTarget -32000",
    );
    expect(startFailure(new Error("Xvfb exited with 1"))).toBe("Error: Xvfb exited with 1");
  });
});
