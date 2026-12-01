import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import * as tasksApi from "../../../api/tasks";
import { useAuthStore } from "../../../stores/auth-store";
import { useInboxReadStore } from "../../../stores/inbox-read-store";
import { useTabsStore } from "../../../stores/tabs-store";
import { type Task, useTaskStore } from "../../../stores/task-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, { ResizeObserver: FakeResizeObserver });

const pages: Array<{ tasks: unknown[]; nextCursor: string | null }> = [];
const asked: Array<{ cursor?: string | null; scope?: string }> = [];
const { TabLauncherCommand } = await import("../TabLauncher");

function task(index: number): Task {
  return {
    id: `task-${index}`,
    title: `Chat ${index}`,
    brief: "",
    createdBy: "me",
    createdAt: "2026-10-01T00:00:00.000Z",
    lastActivityAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
  } as unknown as Task;
}

/** A server row for chat `index`, as `GET /tasks?scope=mine` answers it. */
function serverRow(index: number) {
  const { id, title, createdAt, lastActivityAt } = task(index);
  return { id, title, brief: "", status: "review", createdAt, lastActivityAt, createdBy: "me", source: "agent" };
}
const serverPage = (indexes: number[], nextCursor: string | null) => ({
  tasks: indexes.map(serverRow),
  nextCursor,
});

let root: Root | null = null;
let doneCalls = 0;

async function render(): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  // cmdk reads the focused element and schedules frames; linkedom has neither.
  Object.defineProperty(document, "activeElement", { value: document.body, configurable: true });
  Object.assign(globalThis, { cancelAnimationFrame: clearTimeout });
  Object.assign(window, { cancelAnimationFrame: clearTimeout });
  Object.assign(window.HTMLElement.prototype, { scrollIntoView() {} });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <TabLauncherCommand
          allowSplit
          onDone={() => {
            doneCalls += 1;
          }}
        />
      </MemoryRouter>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return document as unknown as Document;
}

const chatTitles = (document: Document) =>
  [...document.querySelectorAll("[cmdk-item]")]
    .map((item) => item.textContent ?? "")
    .filter((text) => text.startsWith("Chat "))
    .map((text) => text.replace(/\s+/g, " ").trim());

const viewMore = (document: Document) =>
  [...document.querySelectorAll("[cmdk-item]")].find(
    (item) => item.getAttribute("data-value") === "view more recent chats",
  );

describe("TabLauncher Recent chats", () => {
  beforeEach(() => {
    doneCalls = 0;
    asked.length = 0;
    pages.length = 0;
    spyOn(tasksApi, "fetchTaskPage").mockImplementation((async (options: {
      cursor?: string | null;
      scope?: string;
    }) => {
      asked.push(options);
      return { ...(pages.shift() ?? { tasks: [], nextCursor: null }), previewBackfillScheduled: 0 };
    }) as never);
    useTabsStore.setState({ tabs: [], activeTabId: null, layout: null, focusedPaneId: null });
    useAuthStore.setState({ user: { id: "me" } } as never);
    // Store order is not activity order: newest sit last.
    useTaskStore.setState({ tasks: Array.from({ length: 12 }, (_, index) => task(index)) });
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  const clickViewMore = async (document: Document) => {
    const button = viewMore(document);
    if (!button) throw new Error("View more is not listed");
    await act(async () => {
      button.dispatchEvent(new (document.defaultView as never as typeof window).Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  test("lists Recent chats first, five newest, and View more adds five without closing the menu", async () => {
    pages.push(serverPage([11, 10, 9, 8, 7, 6, 5, 4, 3, 2], "c1"), serverPage([1, 0], null));
    const document = await render();
    expect(document.querySelectorAll("[cmdk-group]")[0]?.textContent).toContain("Recent chats");
    expect(chatTitles(document)).toEqual(["Chat 11", "Chat 10", "Chat 9", "Chat 8", "Chat 7"]);
    expect(asked[0]).toMatchObject({ scope: "mine" });

    // The first read already covers ten chats: no further request.
    await clickViewMore(document);
    expect(chatTitles(document)).toHaveLength(10);
    expect(chatTitles(document)[9]).toBe("Chat 2");
    expect(asked).toHaveLength(1);
    expect(doneCalls).toBe(0);

    // The next five come from the server's next page, which ends the history.
    await clickViewMore(document);
    expect(asked[1]).toMatchObject({ scope: "mine", cursor: "c1" });
    expect(chatTitles(document)).toHaveLength(12);
    expect(viewMore(document)).toBeUndefined();
    expect(doneCalls).toBe(0);
  });

  test("older chats the store happens to hold never jump ahead of the chats in between", async () => {
    // The store holds the newest four plus one far older chat (as a project list leaves it).
    useTaskStore.setState({ tasks: [task(11), task(10), task(9), task(8), task(0)] });
    pages.push(serverPage([11, 10, 9, 8, 7, 6, 5, 4, 3, 2], "c1"));
    const document = await render();
    await clickViewMore(document);
    // The server's run, in its order: the old chat is not listed ahead of chats 7 to 2.
    expect(chatTitles(document)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((index) => `Chat ${index}`));
  });

  test("a failed first read offers Retry, and Retry reads it again", async () => {
    spyOn(tasksApi, "fetchTaskPage").mockRejectedValueOnce(new Error("offline"));
    const document = await render();
    expect(chatTitles(document)).toHaveLength(5);
    expect(viewMore(document)?.textContent).toContain("Retry");
    pages.push(serverPage([11, 10, 9, 8, 7, 6, 5, 4, 3, 2], null));
    await clickViewMore(document);
    expect(chatTitles(document)).toHaveLength(10);
    expect(viewMore(document)?.textContent ?? "").not.toContain("Retry");
  });

  test("a failed first read with nothing cached still shows Retry, and Retry recovers", async () => {
    useTaskStore.setState({ tasks: [] });
    spyOn(tasksApi, "fetchTaskPage").mockRejectedValueOnce(new Error("offline"));
    const document = await render();
    expect(chatTitles(document)).toHaveLength(0);
    expect(viewMore(document)?.textContent).toContain("Retry");
    pages.push(serverPage([4, 3, 2, 1, 0], null));
    await clickViewMore(document);
    expect(chatTitles(document)).toHaveLength(5);
    expect(viewMore(document)).toBeUndefined();
  });

  test("View more counts chats that still exist: archiving between clicks does not stall paging", async () => {
    const newest = Array.from({ length: 20 }, (_, index) => 19 - index);
    pages.push(serverPage(newest, "c1"), serverPage([100, 101], null));
    const document = await render();
    await clickViewMore(document);
    await clickViewMore(document);
    expect(chatTitles(document)).toHaveLength(15);
    expect(asked).toHaveLength(1);
    // Two of the fifteen listed chats are archived elsewhere. The twenty read ids no longer
    // mean twenty rows, so the next click must reach for the next server page.
    await act(async () => {
      useTaskStore.setState((state) => ({
        tasks: state.tasks.filter((item) => !["task-19", "task-18"].includes(item.id)),
      }));
    });
    await clickViewMore(document);
    expect(asked[1]).toMatchObject({ scope: "mine", cursor: "c1" });
    expect(chatTitles(document)).toHaveLength(20);
  });

  test("chats first reached through View more take their read receipts from the server", async () => {
    useTaskStore.setState({ tasks: [] });
    useInboxReadStore.setState({ readAt: {}, pending: {} });
    const read = { ...serverRow(3), readActivityAt: "2026-10-02T00:00:00.000Z" };
    pages.push({ tasks: [serverRow(4), read], nextCursor: null });
    await render();
    expect(useInboxReadStore.getState().readAt["task-3"]).toBe("2026-10-02T00:00:00.000Z");
  });

  test("a failed server page keeps the list and offers Retry", async () => {
    pages.push(serverPage([11, 10, 9, 8, 7], "c1"));
    const document = await render();
    spyOn(tasksApi, "fetchTaskPage").mockRejectedValue(new Error("offline"));
    await clickViewMore(document);
    expect(chatTitles(document)).toHaveLength(5);
    expect(viewMore(document)?.textContent).toContain("Retry");
  });

  test("a read answered after the menu closed leaves the task store alone", async () => {
    let release: (value: unknown) => void = () => {};
    spyOn(tasksApi, "fetchTaskPage").mockImplementation(
      (() =>
        new Promise((resolve) => {
          release = resolve;
        })) as never,
    );
    await render();
    await act(async () => root?.unmount());
    root = null;
    await act(async () => {
      release({ ...serverPage([99], null), previewBackfillScheduled: 0 });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useTaskStore.getState().tasks.some((item) => item.id === "task-99")).toBe(false);
  });
});
