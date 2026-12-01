import { describe, expect, test } from "bun:test";
import { filterUnreadChats, type RecentsChatLike, recentsChatState, unreadChatReceipts } from "../recents-read-state";

function chat(id: string, overrides: Partial<RecentsChatLike> = {}): RecentsChatLike {
  return {
    id,
    createdAt: "2026-10-09T08:00:00.000Z",
    lastActivityAt: "2026-10-09T09:00:00.000Z",
    contentAt: "2026-10-09T09:00:00.000Z",
    provider: "claude",
    sessionStatus: "idle",
    status: "completed",
    ...overrides,
  };
}

describe("recentsChatState", () => {
  test("a chat never opened is unread, and names its agent", () => {
    expect(recentsChatState(chat("a"), {})).toEqual({ provider: "claude", running: false, unread: true });
  });

  test("a receipt at the newest message reads the chat", () => {
    expect(recentsChatState(chat("a"), { a: "2026-10-09T09:00:00.000Z" }).unread).toBe(false);
  });

  test("a running session is working, and an unknown agent stays null", () => {
    const state = recentsChatState(chat("a", { provider: undefined, sessionStatus: "running" }), {});
    expect(state.running).toBe(true);
    expect(state.provider).toBeNull();
  });
});

describe("unreadChatReceipts", () => {
  test("acknowledges only the unread chats, each at its own newest activity", () => {
    const receipts = unreadChatReceipts(
      [
        chat("read", { lastActivityAt: "2026-10-09T09:00:00.000Z" }),
        chat("new", { contentAt: "2026-10-09T10:00:00.000Z", lastActivityAt: "2026-10-09T10:05:00.000Z" }),
        chat("never-opened", { lastActivityAt: null, contentAt: null }),
      ],
      { read: "2026-10-09T09:00:00.000Z", new: "2026-10-09T09:30:00.000Z" },
    );
    expect(receipts).toEqual([
      // The touch after the message is newer than the message itself, so the
      // receipt covers both and a status change cannot relight the dot.
      { id: "new", activityAt: "2026-10-09T10:05:00.000Z" },
      { id: "never-opened", activityAt: "2026-10-09T08:00:00.000Z" },
    ]);
  });

  test("returns nothing when every chat is read", () => {
    expect(unreadChatReceipts([chat("a")], { a: "2026-10-09T09:00:00.000Z" })).toEqual([]);
  });

  test("skips a chat with no time the server would accept", () => {
    const broken = chat("broken", { createdAt: "not-a-date", lastActivityAt: null, contentAt: null });
    expect(unreadChatReceipts([broken], {})).toEqual([]);
  });
});

describe("filterUnreadChats", () => {
  test("off keeps the same list reference", () => {
    const tasks = [chat("a"), chat("b")];
    expect(filterUnreadChats(tasks, {}, false)).toBe(tasks);
  });

  test("on keeps only unread chats, in order", () => {
    const tasks = [chat("a"), chat("b"), chat("c")];
    const result = filterUnreadChats(tasks, { b: "2026-10-09T09:00:00.000Z" }, true);
    expect(result.map((task) => task.id)).toEqual(["a", "c"]);
  });
});
