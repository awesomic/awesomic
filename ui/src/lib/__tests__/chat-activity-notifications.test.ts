import { describe, expect, test } from "bun:test";
import {
  type ChatActivitySnapshot,
  type ChatActivityTask,
  reconcileChatActivityNotifications,
} from "../chat-activity-notifications";

const chat = (id: string, activityAt: string | null, title: string | null = `Chat ${id}`): ChatActivityTask => ({
  id,
  title,
  brief: `Brief ${id}`,
  createdAt: "2026-08-10T10:00:00.000Z",
  lastActivityAt: activityAt,
  notificationFollowing: true,
});

describe("reconcileChatActivityNotifications", () => {
  test("silently establishes the initial hydration baseline", () => {
    const result = reconcileChatActivityNotifications(null, [chat("a", "2026-08-10T11:00:00.000Z")], null);

    expect(result.notifications).toEqual([]);
    expect(result.snapshot).toEqual({ a: "2026-08-10T11:00:00.000Z" });
  });

  test("reports only chats whose activity advanced", () => {
    const previous: ChatActivitySnapshot = {
      a: "2026-08-10T11:00:00.000Z",
      b: "2026-08-10T11:00:00.000Z",
    };

    const result = reconcileChatActivityNotifications(
      previous,
      [chat("a", "2026-08-10T11:01:00.000Z", "Fresh answer"), chat("b", "2026-08-10T11:00:00.000Z")],
      null,
    );

    expect(result.notifications).toEqual([
      { taskId: "a", title: "Fresh answer", activityAt: "2026-08-10T11:01:00.000Z" },
    ]);
  });

  test("suppresses the active chat and still advances its dedupe baseline", () => {
    const previous: ChatActivitySnapshot = { a: "2026-08-10T11:00:00.000Z" };
    const activeAdvance = reconcileChatActivityNotifications(previous, [chat("a", "2026-08-10T11:01:00.000Z")], "a");

    expect(activeAdvance.notifications).toEqual([]);
    expect(activeAdvance.snapshot).toEqual({ a: "2026-08-10T11:01:00.000Z" });

    const afterNavigation = reconcileChatActivityNotifications(
      activeAdvance.snapshot,
      [chat("a", "2026-08-10T11:01:00.000Z")],
      null,
    );
    expect(afterNavigation.notifications).toEqual([]);
  });

  test("does not notify for a newly discovered chat, stale data, or malformed activity", () => {
    const previous: ChatActivitySnapshot = { a: "2026-08-10T11:00:00.000Z" };
    const result = reconcileChatActivityNotifications(
      previous,
      [chat("a", "2026-08-10T10:59:00.000Z"), chat("b", "2026-08-10T11:10:00.000Z"), chat("c", "not-a-date")],
      null,
    );

    expect(result.notifications).toEqual([]);
    expect(result.snapshot).toEqual({
      a: "2026-08-10T11:00:00.000Z",
      b: "2026-08-10T11:10:00.000Z",
      c: "2026-08-10T10:00:00.000Z",
    });
  });

  test("falls back to the brief when the chat has no title", () => {
    const previous: ChatActivitySnapshot = { a: "2026-08-10T11:00:00.000Z" };
    const task = chat("a", "2026-08-10T11:01:00.000Z", null);

    const result = reconcileChatActivityNotifications(previous, [task], null);

    expect(result.notifications[0]?.title).toBe("Brief a");
  });

  test("names the chat with readable paths, never a /vercel/ path", () => {
    const previous: ChatActivitySnapshot = { a: "2026-08-10T11:00:00.000Z" };
    const task = chat(
      "a",
      "2026-08-10T11:01:00.000Z",
      "Saved /vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/report.md",
    );

    const result = reconcileChatActivityNotifications(previous, [task], null);

    expect(result.notifications[0]?.title).toBe("Saved ./report.md");
  });

  test("baselines but never notifies a task the current user does not follow", () => {
    const previous: ChatActivitySnapshot = { a: "2026-08-10T11:00:00.000Z" };
    const result = reconcileChatActivityNotifications(
      previous,
      [{ ...chat("a", "2026-08-10T11:01:00.000Z"), notificationFollowing: false }],
      null,
    );
    expect(result.notifications).toEqual([]);
    expect(result.snapshot).toEqual({ a: "2026-08-10T11:01:00.000Z" });
  });
});
