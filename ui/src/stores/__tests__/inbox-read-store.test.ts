import { beforeEach, describe, expect, test } from "bun:test";
import { type InboxReadTask, isTaskUnread, newestActivityIso, parseTime, useInboxReadStore } from "../inbox-read-store";

function task(id: string, patch: Partial<InboxReadTask> = {}): InboxReadTask {
  return { id, createdAt: "2026-05-01T12:00:00.000Z", lastActivityAt: null, ...patch };
}

beforeEach(() => {
  useInboxReadStore.setState({ readAt: {} });
});

describe("parseTime", () => {
  test("parses valid ISO to epoch ms and returns NaN for missing/malformed", () => {
    expect(parseTime("2026-05-01T00:00:00.000Z")).toBe(Date.parse("2026-05-01T00:00:00.000Z"));
    expect(Number.isNaN(parseTime(null))).toBe(true);
    expect(Number.isNaN(parseTime(undefined))).toBe(true);
    expect(Number.isNaN(parseTime("not-a-date"))).toBe(true);
  });
});

describe("newestActivityIso", () => {
  test("returns the newest parseable candidate and null when none are valid", () => {
    expect(newestActivityIso(null, undefined, "not-a-date")).toBeNull();
    expect(newestActivityIso("2026-05-10T12:00:00.000Z", "2026-05-12T12:00:00.000Z", "2026-05-11T12:00:00.000Z")).toBe(
      "2026-05-12T12:00:00.000Z",
    );
    expect(newestActivityIso("garbage", "2026-05-10T12:00:00.000Z")).toBe("2026-05-10T12:00:00.000Z");
  });
});

describe("isTaskUnread", () => {
  test("unseen task is unread (Gmail-faithful default)", () => {
    expect(isTaskUnread(task("a", { lastActivityAt: "2026-05-10T12:00:00.000Z" }), {})).toBe(true);
  });

  test("seen at-or-after latest activity is read", () => {
    const t = task("a", { lastActivityAt: "2026-05-10T12:00:00.000Z" });
    expect(isTaskUnread(t, { a: "2026-05-10T12:00:00.000Z" })).toBe(false);
    expect(isTaskUnread(t, { a: "2026-05-11T12:00:00.000Z" })).toBe(false);
  });

  test("activity newer than the receipt is unread again", () => {
    const t = task("a", { lastActivityAt: "2026-05-12T12:00:00.000Z" });
    expect(isTaskUnread(t, { a: "2026-05-10T12:00:00.000Z" })).toBe(true);
  });

  test("falls back to createdAt when lastActivityAt is null", () => {
    const t = task("a", { createdAt: "2026-05-15T12:00:00.000Z", lastActivityAt: null });
    expect(isTaskUnread(t, { a: "2026-05-10T12:00:00.000Z" })).toBe(true);
    expect(isTaskUnread(t, { a: "2026-05-16T12:00:00.000Z" })).toBe(false);
  });

  test("fails open to unread on a malformed receipt or activity timestamp", () => {
    expect(isTaskUnread(task("a", { lastActivityAt: "2026-05-10T12:00:00.000Z" }), { a: "garbage" })).toBe(true);
    expect(isTaskUnread(task("a", { createdAt: "bad", lastActivityAt: null }), { a: "2026-05-10T12:00:00.000Z" })).toBe(
      true,
    );
  });
});

describe("useInboxReadStore actions", () => {
  test("markRead records the activity timestamp; markUnread drops it", () => {
    const { markRead, markUnread } = useInboxReadStore.getState();
    markRead("a", "2026-05-10T12:00:00.000Z");
    expect(useInboxReadStore.getState().readAt.a).toBe("2026-05-10T12:00:00.000Z");
    expect(
      isTaskUnread(task("a", { lastActivityAt: "2026-05-10T12:00:00.000Z" }), useInboxReadStore.getState().readAt),
    ).toBe(false);

    markUnread("a");
    expect("a" in useInboxReadStore.getState().readAt).toBe(false);
    expect(
      isTaskUnread(task("a", { lastActivityAt: "2026-05-10T12:00:00.000Z" }), useInboxReadStore.getState().readAt),
    ).toBe(true);
  });

  test("markRead does not regress a newer valid receipt", () => {
    const { markRead } = useInboxReadStore.getState();
    markRead("a", "2026-05-12T12:00:00.000Z");
    const newerReadAt = useInboxReadStore.getState().readAt;

    markRead("a", "2026-05-10T12:00:00.000Z");

    expect(useInboxReadStore.getState().readAt).toBe(newerReadAt);
    expect(useInboxReadStore.getState().readAt.a).toBe("2026-05-12T12:00:00.000Z");
  });

  test("markRead preserves fail-open behavior for malformed activity timestamps", () => {
    useInboxReadStore.getState().markRead("a", "not-a-date");

    const readAt = useInboxReadStore.getState().readAt;
    expect(readAt.a).toBe("not-a-date");
    expect(isTaskUnread(task("a", { lastActivityAt: "2026-05-10T12:00:00.000Z" }), readAt)).toBe(true);
  });

  test("markUnread on an absent task is a no-op (stable reference)", () => {
    const before = useInboxReadStore.getState().readAt;
    useInboxReadStore.getState().markUnread("missing");
    expect(useInboxReadStore.getState().readAt).toBe(before);
  });

  test("markAllRead acknowledges only the supplied entries at their own activity", () => {
    useInboxReadStore.getState().markAllRead([
      { id: "a", activityAt: "2026-05-10T12:00:00.000Z" },
      { id: "b", activityAt: "2026-05-11T12:00:00.000Z" },
    ]);
    const { readAt } = useInboxReadStore.getState();
    expect(readAt.a).toBe("2026-05-10T12:00:00.000Z");
    expect(readAt.b).toBe("2026-05-11T12:00:00.000Z");
    // A task that was not in the batch stays unread.
    expect(isTaskUnread(task("c", { lastActivityAt: "2026-05-09T12:00:00.000Z" }), readAt)).toBe(true);
  });

  test("markAllRead does not regress a newer valid receipt with stale batch activity", () => {
    useInboxReadStore.setState({ readAt: { a: "2026-05-12T12:00:00.000Z" } });

    useInboxReadStore.getState().markAllRead([
      { id: "a", activityAt: "2026-05-10T12:00:00.000Z" },
      { id: "b", activityAt: "2026-05-11T12:00:00.000Z" },
    ]);

    expect(useInboxReadStore.getState().readAt).toEqual({
      a: "2026-05-12T12:00:00.000Z",
      b: "2026-05-11T12:00:00.000Z",
    });
  });
});

describe("markAllRead force", () => {
  test("a covered receipt is skipped unless forced (the server may have lost it)", () => {
    const at = "2026-05-12T12:00:00.000Z";
    useInboxReadStore.setState({ readAt: { a: at }, pending: {} });
    void useInboxReadStore.getState().markAllRead([{ id: "a", activityAt: at }]);
    expect(useInboxReadStore.getState().pending.a).toBeUndefined();
    void useInboxReadStore.getState().markAllRead([{ id: "a", activityAt: at }], { force: true });
    expect(useInboxReadStore.getState().pending.a).toBeGreaterThan(0);
  });
});

describe("markAllRead force keeps the newer local receipt", () => {
  test("a forced, older entry is sent but never moves the local receipt back", () => {
    useInboxReadStore.setState({ readAt: { a: "2026-05-12T12:00:00.000Z" }, pending: {} });
    void useInboxReadStore
      .getState()
      .markAllRead([{ id: "a", activityAt: "2026-05-10T12:00:00.000Z" }], { force: true });
    expect(useInboxReadStore.getState().readAt.a).toBe("2026-05-12T12:00:00.000Z");
  });
});

describe("unread follows messages, not row touches", () => {
  const readAt = { chat: "2026-09-30T12:00:00.000Z" };

  test("a chat whose row was touched with no new message stays read", () => {
    // What production looked like: a status write, a preview capture or a
    // rename moved the chat's activity hours past the receipt while its
    // transcript stood still, and the rail lit an unread dot over a chat with
    // nothing to open. Reopening never cleared it.
    expect(
      isTaskUnread(
        {
          id: "chat",
          createdAt: "2026-09-30T09:00:00.000Z",
          lastActivityAt: "2026-09-30T18:00:00.000Z",
          contentAt: "2026-09-30T11:59:00.000Z",
        },
        readAt,
      ),
    ).toBe(false);
  });

  test("a message that lands after the receipt still marks the chat unread", () => {
    expect(
      isTaskUnread(
        {
          id: "chat",
          createdAt: "2026-09-30T09:00:00.000Z",
          lastActivityAt: "2026-09-30T18:00:00.000Z",
          contentAt: "2026-09-30T12:00:00.001Z",
        },
        readAt,
      ),
    ).toBe(true);
  });

  test("a row from a cache written before the server sent contentAt keeps the old answer", () => {
    expect(
      isTaskUnread(
        { id: "chat", createdAt: "2026-09-30T09:00:00.000Z", lastActivityAt: "2026-09-30T18:00:00.000Z" },
        readAt,
      ),
    ).toBe(true);
  });

  test("a chat that holds no message yet is read once acknowledged", () => {
    expect(
      isTaskUnread(
        {
          id: "chat",
          createdAt: "2026-09-30T09:00:00.000Z",
          lastActivityAt: "2026-09-30T18:00:00.000Z",
          contentAt: "2026-09-30T09:00:00.000Z",
        },
        readAt,
      ),
    ).toBe(false);
  });
});
