import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Row } from "@/api/chat-v1-types";
import type { NavSectionId } from "@/components/nav/section-for-path";
import * as uiActual from "@/components/ui";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  localStorage: { getItem: () => null, setItem: () => {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});

const row = (id: string, kind: Row["kind"]): Row => ({
  id,
  kind,
  title: id,
  project: null,
  parent: null,
  peer: kind === "dm" ? { id: `user-${id}`, name: id, avatarUrl: null } : null,
  state: null,
  unread: false,
  unreadCount: 0,
  lastActivityAt: "2026-11-09T10:00:00.000Z",
  preview: { authorName: "", text: "hi" },
  task: null,
  muted: false,
  pinned: true,
});
const rows = [row("agent-chat", "agent"), row("roman", "dm")];

mock.module("@/components/project/people-recents", () => ({
  usePeopleRecents: () => ({ rows, loaded: true, error: null }),
}));
mock.module("@/components/project/use-chat-pin", () => ({
  usePinnedChatIds: () => new Set(rows.map((r) => r.id)),
}));
mock.module("@/components/project/rail-section-header", () => ({
  RailSectionHeader: ({ label }: { label: string }) => <h3>{label}</h3>,
}));
mock.module("@/components/project/personal-sidebar-view", () => ({
  PeopleRailRow: ({ row, keepSection }: { row: Row; keepSection?: NavSectionId }) => (
    <li data-chat={row.id} data-keep={keepSection ?? "route"} />
  ),
}));
const passThrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
mock.module("@/components/ui", () => ({ ...uiActual, SidebarMenuItem: passThrough, SidebarMenuSub: passThrough }));
mock.module("@/components/ui/collapsible", () => ({ Collapsible: passThrough, CollapsibleContent: passThrough }));

const { PersonalPinnedRail } = await import("./PersonalPinnedRail");

let root: Root | undefined;
let container: HTMLDivElement;
const render = async (zone: "tasks" | "messages") => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<PersonalPinnedRail zone={zone} />));
  return Object.fromEntries(
    Array.from(container.querySelectorAll("[data-chat]")).map((el) => [el.dataset.chat, el.dataset.keep]),
  );
};

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

test("a pinned agent chat opened from Chats' Pinned keeps Chats selected", async () => {
  expect(await render("messages")).toEqual({ "agent-chat": "messages", roman: "route" });
});

test("a pinned agent chat opened from Tasks' Pinned stays under Tasks", async () => {
  expect(await render("tasks")).toEqual({ "agent-chat": "route" });
});
