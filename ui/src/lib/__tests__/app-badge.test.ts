import { beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { applyAppBadge, badgeHiddenChatIds, countUnreadChats } from "../app-badge";

const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-02T00:00:00.000Z";

function chat(id: string, extra: Record<string, unknown> = {}) {
  return { id, createdAt: OLD, lastActivityAt: NEW, contentAt: NEW, notificationFollowing: true, ...extra };
}

beforeEach(() => {
  const { window: testWindow } = parseHTML("<!doctype html><html></html>");
  Object.assign(globalThis, { window: testWindow, document: testWindow.document });
});

describe("countUnreadChats", () => {
  test("counts chats with content newer than the receipt", () => {
    expect(countUnreadChats([chat("a"), chat("b"), chat("c")], { a: NEW, b: OLD })).toBe(2);
  });

  test("skips unfollowed, open, hidden and duplicate chats", () => {
    const chats = [chat("a"), chat("a"), chat("b", { notificationFollowing: false }), chat("c"), chat("d")];
    expect(countUnreadChats(chats, {}, { activeTaskId: "c", hiddenIds: new Set(["d"]) })).toBe(1);
  });

  test("a stale row without the follow flag still counts", () => {
    expect(countUnreadChats([chat("a", { notificationFollowing: undefined })], {})).toBe(1);
  });

  test("falls back to activity when contentAt is missing", () => {
    expect(countUnreadChats([chat("a", { contentAt: null })], { a: OLD })).toBe(1);
    expect(countUnreadChats([chat("a", { contentAt: null })], { a: NEW })).toBe(0);
  });
});

describe("badgeHiddenChatIds", () => {
  test("drops chats pending removal or deleted locally, keeps other mutations", () => {
    const hidden = badgeHiddenChatIds({ a: true, b: false }, { c: { kind: "delete" }, d: { kind: "rename" } });
    expect([...hidden].sort()).toEqual(["a", "c"]);
    expect(badgeHiddenChatIds(null, undefined).size).toBe(0);
  });
});

describe("applyAppBadge", () => {
  test("uses the Badging API and clears at zero", async () => {
    const calls: string[] = [];
    const nav = {
      setAppBadge: async (n?: number) => void calls.push(`set:${n}`),
      clearAppBadge: async () => void calls.push("clear"),
    };
    await applyAppBadge(3, nav);
    await applyAppBadge(0, nav);
    await applyAppBadge(-2.5, nav);
    expect(calls).toEqual(["set:3", "clear", "clear"]);
  });

  test("prefers the native shell method and swallows failures", async () => {
    const counts: number[] = [];
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      Capacitor: {
        Plugins: { AwesomicShell: { setBadgeCount: async ({ count }: { count: number }) => counts.push(count) } },
      },
    });
    await applyAppBadge(4, {
      setAppBadge: async () => {
        throw new Error("must not be used");
      },
    });
    expect(counts).toEqual([4]);
  });

  test("a refused badge never throws", async () => {
    await expect(
      applyAppBadge(1, { setAppBadge: async () => Promise.reject(new Error("denied")) }),
    ).resolves.toBeUndefined();
  });
});
