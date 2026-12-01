import { describe, expect, it } from "bun:test";
import { duplicateAndOpenChat } from "../duplicate-chat";

interface DuplicateChatTab {
  close(): void;
  location: { replace(href: string): void };
}

function tab(): { tab: DuplicateChatTab; closeCalls: number; replacements: string[] } {
  const replacements: string[] = [];
  let closeCalls = 0;
  return {
    tab: {
      close: () => {
        closeCalls += 1;
      },
      location: {
        replace: (href) => {
          replacements.push(href);
        },
      },
    },
    get closeCalls() {
      return closeCalls;
    },
    replacements,
  };
}

describe("duplicateAndOpenChat", () => {
  it("opens the completed duplicate in a new tab", async () => {
    const opened = tab();
    const navigated: string[] = [];

    await duplicateAndOpenChat({
      duplicateTask: async () => ({ id: "duplicate-task" }),
      navigate: (href) => navigated.push(href),
      openTab: () => opened.tab,
      currentHref: "https://studio.localhost/tasks/source-task",
    });

    expect(opened.replacements).toEqual(["/tasks/duplicate-task"]);
    expect(navigated).toEqual([]);
    expect(opened.closeCalls).toBe(0);
  });

  it("closes the opened tab when duplication fails", async () => {
    const opened = tab();

    await duplicateAndOpenChat({
      duplicateTask: async () => null,
      navigate: () => undefined,
      openTab: () => opened.tab,
      currentHref: "https://studio.localhost/tasks/source-task",
    });

    expect(opened.closeCalls).toBe(1);
    expect(opened.replacements).toEqual([]);
  });

  it("closes the opened tab and preserves a thrown duplication error", async () => {
    const opened = tab();
    const failure = new Error("duplicate failed");

    await expect(
      duplicateAndOpenChat({
        duplicateTask: async () => Promise.reject(failure),
        navigate: () => undefined,
        openTab: () => opened.tab,
        currentHref: "https://studio.localhost/tasks/source-task",
      }),
    ).rejects.toBe(failure);

    expect(opened.closeCalls).toBe(1);
  });

  it("falls back to the current tab when the browser blocks the popup", async () => {
    const navigated: string[] = [];

    await duplicateAndOpenChat({
      duplicateTask: async () => ({ id: "duplicate-task" }),
      navigate: (href) => navigated.push(href),
      openTab: () => null,
      currentHref: "https://studio.localhost/tasks/source-task",
    });

    expect(navigated).toEqual(["/tasks/duplicate-task"]);
  });

  it("never opens an empty tab while reserving the popup during the user gesture", async () => {
    const opened = tab();
    const calls: Array<[string, string]> = [];
    let popupOpened = false;

    await duplicateAndOpenChat({
      duplicateTask: async () => {
        expect(popupOpened).toBe(true);
        return { id: "duplicate-task" };
      },
      navigate: () => undefined,
      openTab: (href, target) => {
        calls.push([href, target]);
        popupOpened = true;
        return opened.tab;
      },
      currentHref: "https://studio.localhost/tasks/source-task",
    });

    expect(calls).toEqual([["https://studio.localhost/tasks/source-task", "_blank"]]);
  });
});
