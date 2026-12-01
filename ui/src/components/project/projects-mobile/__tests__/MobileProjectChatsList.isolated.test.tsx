/**
 * The row's own contract on a phone: opening a chat reads it first, then
 * navigates. The chat page reads it too once it mounts, so only this order
 * proves the row does its half — which is what keeps the list from flashing an
 * unread dot on the way out, and what makes the row behave the same here as in
 * Recents.
 */

import { describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const order: string[] = [];

const forwarded: Record<string, unknown>[] = [];
mock.module("@/components/project/recents-mobile/MobileGenerationRow", () => ({
  MobileGenerationRow: (props: { title: string; onClick: () => void }) => {
    forwarded.push(props);
    return createElement("button", { type: "button", "data-row": props.title, onClick: props.onClick }, props.title);
  },
}));
mock.module("@/components/project/sidebar-navigation-helpers", () => ({ isChatRunning: () => false }));
mock.module("@/lib/task-artifact-preview", () => ({
  buildTaskArtifactPreview: (task: { id: string; title: string }) => ({
    taskId: task.id,
    title: task.title,
    updatedAt: "2026-08-21T10:00:00Z",
  }),
}));
mock.module("@/stores/inbox-read-store", () => ({
  isTaskUnread: () => true,
  useInboxReadStore: (selector: (state: { readAt: Record<string, string> }) => unknown) => selector({ readAt: {} }),
}));

const { MobileProjectChatsList } = await import("../MobileProjectChatsList");

describe("MobileProjectChatsList", () => {
  test("reads a chat before it opens it", async () => {
    const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
    const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
    const saved = Object.fromEntries(
      [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
        key,
        (globalThis as Record<string, unknown>)[key],
      ]),
    );
    Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(MobileProjectChatsList, {
            tasks: [
              {
                id: "task-1",
                title: "Pricing page",
                createdAt: "2026-08-20T10:00:00Z",
                lastActivityAt: "2026-08-21T09:00:00Z",
                lastMessageRole: "user",
                lastMessageAuthorName: "Ada Example",
                lastMessageAuthorAvatarUrl: "/api/users/roman/avatar?v=1",
              },
            ] as unknown as Parameters<typeof MobileProjectChatsList>[0]["tasks"],
            onOpen: (id: string) => order.push(`open:${id}`),
            onRead: (id: string, iso: string | null) => order.push(`read:${id}:${iso}`),
            onRename: () => {},
            onArchive: () => {},
            onToggleRead: () => {},
          }),
        );
      });
      const row = container.querySelector<HTMLElement>("[data-row]");
      await act(async () => {
        row?.dispatchEvent(new window.Event("click", { bubbles: true }));
      });
      expect(order).toEqual(["read:task-1:2026-08-21T09:00:00Z", "open:task-1"]);
      // Every prop that decides the leading slot is optional, so a call site
      // that drops one keeps compiling and quietly shows the agent icon
      // instead of the person who wrote last.
      expect(forwarded[0]).toMatchObject({
        lastMessageRole: "user",
        lastMessageAuthorName: "Ada Example",
        lastMessageAuthorAvatarUrl: "/api/users/roman/avatar?v=1",
      });
      await act(async () => root.unmount());
    } finally {
      Object.assign(globalThis, saved);
    }
  });
});
