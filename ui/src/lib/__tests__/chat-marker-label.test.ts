import { describe, expect, test } from "bun:test";
import { resolveChatMarkerLabels } from "../chat-marker-label";

const labels = (over: Partial<Parameters<typeof resolveChatMarkerLabels>[0]> = {}) =>
  resolveChatMarkerLabels({ hasIcon: true, providerLabel: "Claude", running: false, unread: false, ...over });

describe("resolveChatMarkerLabels", () => {
  test("the icon speaks while the agent works", () => {
    expect(labels({ running: true })).toEqual({ iconLabel: "Claude is working", statusLabel: null });
  });

  test("a chat running before its provider is known is never silent", () => {
    // The spinner is on screen either way, so the trailing slot has to speak.
    expect(labels({ hasIcon: false, running: true })).toEqual({ iconLabel: null, statusLabel: "Working" });
  });

  test("unread is announced on the trailing dot, alongside the agent name", () => {
    expect(labels({ unread: true })).toEqual({ iconLabel: "Claude chat", statusLabel: "Unread" });
    expect(labels({ hasIcon: false, unread: true })).toEqual({ iconLabel: null, statusLabel: "Unread" });
  });

  test("a read chat with a known agent names only the agent", () => {
    expect(labels()).toEqual({ iconLabel: "Claude chat", statusLabel: null });
  });

  test("a read chat with no agent has nothing to say", () => {
    expect(labels({ hasIcon: false })).toEqual({ iconLabel: null, statusLabel: null });
  });

  test("running beats unread in both slots", () => {
    expect(labels({ running: true, unread: true })).toEqual({ iconLabel: "Claude is working", statusLabel: null });
    expect(labels({ hasIcon: false, running: true, unread: true })).toEqual({
      iconLabel: null,
      statusLabel: "Working",
    });
  });
});
