import { afterEach, describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
  formatPendingAssistantStatus,
  formatRunningStatusElapsed,
  PENDING_ELAPSED_VISIBLE_MS,
  PENDING_HEAVY_LOAD_MS,
  RunningStatus,
} from "../RunningStatus";

const originalDateNow = Date.now;

afterEach(() => {
  Date.now = originalDateNow;
});

describe("formatRunningStatusElapsed", () => {
  test("shows whole seconds for live sub-minute work", () => {
    expect(formatRunningStatusElapsed(1_450)).toBe("1s");
    expect(formatRunningStatusElapsed(36_000)).toBe("36s");
  });

  test("keeps minute labels compact", () => {
    expect(formatRunningStatusElapsed(65_430)).toBe("1m 05s");
  });
});

describe("RunningStatus", () => {
  test("renders the spinner and live elapsed label", () => {
    Date.now = () => 2_450;

    const html = renderToString(<RunningStatus startedAtMs={1_000} />);

    expect(html).toContain("animate-spin");
    expect(html).toContain("Generating");
    expect(html).toContain("1s");
  });
});

describe("formatPendingAssistantStatus", () => {
  test("keeps the original queued/running copy through 60 seconds", () => {
    expect(formatPendingAssistantStatus(PENDING_ELAPSED_VISIBLE_MS, true)).toBe("Waiting for the next turn");
    expect(formatPendingAssistantStatus(PENDING_ELAPSED_VISIBLE_MS, false)).toBe("Getting started");
  });

  test("shows neutral elapsed feedback after 60 seconds", () => {
    expect(formatPendingAssistantStatus(PENDING_ELAPSED_VISIBLE_MS + 5_430, false)).toBe("Working — 1m 05s");
  });

  test("names the project computer while the turn waits for it, never heavy load", () => {
    expect(formatPendingAssistantStatus(1_000, false, true)).toBe("Starting the project computer…");
    expect(formatPendingAssistantStatus(PENDING_HEAVY_LOAD_MS + 1_000, false, true)).toBe(
      "Starting the project computer… · 5m 01s",
    );
  });

  test("mentions heavy load only after 300 seconds", () => {
    expect(formatPendingAssistantStatus(PENDING_HEAVY_LOAD_MS, false)).toBe("Working — 5m 00s");
    expect(formatPendingAssistantStatus(PENDING_HEAVY_LOAD_MS + 1_000, false)).toBe(
      "Still working — heavy load can add wait time · 5m 01s",
    );
  });
});

describe("formatPendingAssistantStatus with a live agent phase", () => {
  test("says what the agent is doing instead of 'Getting started', then adds elapsed after 60 seconds", () => {
    expect(formatPendingAssistantStatus(2_000, false, false, "Thinking…")).toBe("Thinking…");
    expect(formatPendingAssistantStatus(PENDING_ELAPSED_VISIBLE_MS + 5_430, false, false, "Search web…")).toBe(
      "Search web… · 1m 05s",
    );
    // A live phase proves the agent runs: no heavy-load wording.
    expect(formatPendingAssistantStatus(PENDING_HEAVY_LOAD_MS + 1_000, false, false, "Thinking…")).toBe(
      "Thinking… · 5m 01s",
    );
  });

  test("a live phase outranks the project-computer wait but never a queue wait", () => {
    expect(formatPendingAssistantStatus(1_000, false, true, "Agent ready")).toBe("Agent ready");
    expect(formatPendingAssistantStatus(1_000, true, false, "Thinking…")).toBe("Waiting for the next turn");
  });

  test("no live phase keeps today's copy", () => {
    expect(formatPendingAssistantStatus(1_000, false, false, null)).toBe("Getting started");
  });
});
