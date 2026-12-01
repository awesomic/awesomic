import { describe, expect, test } from "bun:test";
import { BROWSER_AGENT_ACTIVE_WINDOW_MS, BROWSER_UNAVAILABLE_REASONS } from "../../../lib/browser-contract";
import {
  BROWSER_STAGE_COPY,
  BROWSER_UNAVAILABLE_COPY,
  blockedAfterNavigation,
  blockedHostCopy,
  blockedHostUrl,
  browserControl,
  canRetryUnavailable,
  closeNeedsConfirm,
  elapsedLabel,
  isPageOpenedTab,
  RECONNECT_BACKOFF_MS,
  reconnectDelay,
  stageLine,
  TAKING_LONGER_MS,
} from "../browser-view-state";

describe("start copy", () => {
  test("each stage says what is happening", () => {
    expect(BROWSER_STAGE_COPY).toEqual({
      waking_computer: "Waking the project's computer…",
      starting_browser: "Starting your browser…",
      restoring: "Restoring your logins…",
    });
  });

  test("after 30 s the start admits it is slow", () => {
    expect(stageLine("starting_browser", TAKING_LONGER_MS - 1).slow).toBe(false);
    expect(stageLine("starting_browser", TAKING_LONGER_MS).slow).toBe(true);
  });

  test("elapsed time reads plainly", () => {
    expect(elapsedLabel(4_200)).toBe("4 s");
    expect(elapsedLabel(65_000)).toBe("1 min 5 s");
    expect(elapsedLabel(120_000)).toBe("2 min");
  });
});

describe("unavailable copy", () => {
  test("every server reason has its own sentence", () => {
    for (const reason of BROWSER_UNAVAILABLE_REASONS) expect(BROWSER_UNAVAILABLE_COPY[reason]).toBeTruthy();
    expect(BROWSER_UNAVAILABLE_COPY.runtime_unsupported).toBe(
      "The in-app browser isn't available on this project's computer yet.",
    );
    expect(BROWSER_UNAVAILABLE_COPY.image_missing).toBe("The browser isn't installed on this project's computer yet.");
    expect(BROWSER_UNAVAILABLE_COPY.capacity).toBe(
      "This project's computer is already running the most browsers it can (4). Idle browsers close after 15 minutes — try again in a few minutes.",
    );
  });

  test("only reasons a retry can fix offer Try again", () => {
    expect(canRetryUnavailable("capacity")).toBe(true);
    expect(canRetryUnavailable("start_failed")).toBe(true);
    expect(canRetryUnavailable("timed_out")).toBe(true);
    expect(canRetryUnavailable("runtime_unsupported")).toBe(false);
    expect(canRetryUnavailable("image_missing")).toBe(false);
  });
});

describe("reconnect", () => {
  test("backs off 0.5, 1, 2, 4, 8 s, then waits for the person", () => {
    expect(RECONNECT_BACKOFF_MS).toEqual([500, 1000, 2000, 4000, 8000]);
    expect([0, 1, 2, 3, 4, 5].map(reconnectDelay)).toEqual([500, 1000, 2000, 4000, 8000, null]);
  });
});

describe("who drives", () => {
  const now = Date.parse("2026-10-23T12:00:00Z");
  const iso = (offset: number) => new Date(now + offset).toISOString();

  test("the agent drives for 20 s after its last action, then the badge goes", () => {
    expect(BROWSER_AGENT_ACTIVE_WINDOW_MS).toBe(20_000);
    expect(browserControl({ agentActiveAt: iso(-5_000), userControlUntil: null }, now)).toBe("agent");
    expect(browserControl({ agentActiveAt: iso(-19_000), userControlUntil: null }, now)).toBe("agent");
    expect(browserControl({ agentActiveAt: iso(-20_000), userControlUntil: null }, now)).toBe("none");
    expect(browserControl({ agentActiveAt: iso(-45_000), userControlUntil: null }, now)).toBe("none");
  });

  test("the person's hold wins while the agent is around", () => {
    expect(browserControl({ agentActiveAt: iso(-5_000), userControlUntil: iso(10_000) }, now)).toBe("user");
    expect(browserControl({ agentActiveAt: null, userControlUntil: iso(10_000) }, now)).toBe("none");
    expect(browserControl({ agentActiveAt: iso(-5_000), userControlUntil: iso(-1) }, now)).toBe("agent");
  });

  test("closing a tab the agent just used asks first", () => {
    expect(closeNeedsConfirm({ agentActiveAt: iso(-19_000) }, now)).toBe(true);
    expect(closeNeedsConfirm({ agentActiveAt: iso(-21_000) }, now)).toBe(false);
    expect(closeNeedsConfirm({ agentActiveAt: null }, now)).toBe(false);
  });
});

describe("page-opened tabs", () => {
  test("a reported tab that is neither this one nor a known one was opened by the page", () => {
    expect(isPageOpenedTab("a", "b", ["a"])).toBe(true);
    expect(isPageOpenedTab("a", "a", [])).toBe(false);
    expect(isPageOpenedTab("a", "b", ["a", "b"])).toBe(false);
  });
});

describe("an address Awesomic keeps out", () => {
  test("names the host and why, with the way out", () => {
    expect(blockedHostCopy("demo.sites.example.com")).toEqual({
      title: "Awesomic keeps demo.sites.example.com out of the in-app browser",
      body: "It's an Awesomic address or a service that holds one of this project's keys, so it opens only in your own browser.",
    });
    expect(blockedHostUrl("demo.sites.example.com")).toBe("https://demo.sites.example.com/");
    expect(blockedHostUrl("api.example.com:8443")).toBe("https://api.example.com:8443/");
    expect(blockedHostUrl("")).toBeNull();
    expect(blockedHostUrl("evil.com/@x")).toBeNull();
  });

  test("the panel leaves for a new tab or another site, not for an error page or the same host", () => {
    expect(blockedAfterNavigation(null, "https://demo.sites.example.com/")).toBeNull();
    expect(blockedAfterNavigation("demo.sites.example.com", "https://demo.sites.example.com/x")).toBe(
      "demo.sites.example.com",
    );
    expect(blockedAfterNavigation("demo.sites.example.com", "chrome-error://chromewebdata/")).toBe(
      "demo.sites.example.com",
    );
    expect(blockedAfterNavigation("demo.sites.example.com", "about:blank")).toBeNull();
    expect(blockedAfterNavigation("demo.sites.example.com", "https://example.com/")).toBeNull();
  });
});
