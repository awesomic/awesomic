import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as tasksApi from "@/api/tasks";
import { useTaskStore } from "@/stores/task-store";
import { installStoragePolyfills } from "@/test-utils/storage-polyfill";
import { hasEnoughOwnChats, RECENTS_ACTIVITY_MIN_OWN_CHATS, useRecentsOverview } from "../use-recents-overview";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Recents Activity card threshold", () => {
  test("shows from 20 of the user's own chats, not before", () => {
    expect(RECENTS_ACTIVITY_MIN_OWN_CHATS).toBe(20);
    expect(hasEnoughOwnChats(19)).toBe(false);
    expect(hasEnoughOwnChats(20)).toBe(true);
    expect(hasEnoughOwnChats(0)).toBe(false);
  });

  test("Recents gates the card, desktop and the phone Activity tab alike, on that threshold", async () => {
    const page = await Bun.file(resolve(import.meta.dir, "..", "..", "..", "..", "pages", "RecentsPage.tsx")).text();
    expect(page).toContain("const showWidgets = !searchActive && !empty && overview.enoughChats;");
    expect(page).toContain("const mobileActivityTab = showWidgets && overview.hasActivity;");
  });
});

describe("useRecentsOverview own-chat count", () => {
  let root: Root | null = null;
  let enough: boolean | null = null;

  function Harness({ userId }: { userId: string }) {
    enough = useRecentsOverview(userId).enoughChats;
    return null;
  }

  async function renderFor(userId: string): Promise<void> {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    await act(async () => {
      root?.render(<Harness userId={userId} />);
      await Promise.resolve();
    });
  }

  function cacheChats(createdBy: string, count: number): void {
    const tasks = Array.from({ length: count }, (_, index) => ({ id: `t-${createdBy}-${index}`, createdBy }));
    useTaskStore.setState({ tasks: tasks as unknown as ReturnType<typeof useTaskStore.getState>["tasks"] });
  }

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    enough = null;
    useTaskStore.setState({ tasks: [] });
  });

  test("twenty of the user's own chats already in the cache show the card with no request", async () => {
    cacheChats("user-1", 20);
    await renderFor("user-1");
    expect(enough).toBe(true);
  });

  test("other people's chats do not count, and an unanswered read keeps the card hidden", async () => {
    cacheChats("teammate", 40);
    await renderFor("user-1");
    expect(enough).toBe(false);
  });

  test("with an empty cache, one read of the user's own chats decides: a full page shows the card", async () => {
    const read = spyOn(tasksApi, "fetchTaskPage").mockResolvedValue({
      tasks: Array.from({ length: 20 }, () => ({ createdBy: "user-1" })) as never,
      nextCursor: null,
      previewBackfillScheduled: 0,
    });
    await renderFor("user-1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledWith({ scope: "mine", creator: "user-1", limit: 20 });
    expect(enough).toBe(true);
    read.mockRestore();
  });

  test("a short page or a failed read keeps the card hidden", async () => {
    const short = spyOn(tasksApi, "fetchTaskPage").mockResolvedValue({
      tasks: Array.from({ length: 19 }, () => ({ createdBy: "user-1" })) as never,
      nextCursor: null,
      previewBackfillScheduled: 0,
    });
    await renderFor("user-1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(enough).toBe(false);
    short.mockRestore();
    await act(async () => root?.unmount());

    const failed = spyOn(tasksApi, "fetchTaskPage").mockRejectedValue(new Error("offline"));
    await renderFor("user-2");
    await act(async () => {
      await Promise.resolve();
    });
    expect(enough).toBe(false);
    failed.mockRestore();
  });

  test("twenty own chats in the cache answer without a read", async () => {
    const read = spyOn(tasksApi, "fetchTaskPage");
    cacheChats("user-1", 20);
    await renderFor("user-1");
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
});
