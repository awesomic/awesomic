import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Row } from "@/api/chat-v1-types";
import * as uiActual from "@/components/ui";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const romanDm: Row = {
  id: "dm-roman",
  kind: "dm",
  title: "Roman Kovalenko",
  project: null,
  parent: null,
  peer: { id: "user-roman", name: "Roman Kovalenko", avatarUrl: null },
  state: null,
  unread: true,
  unreadCount: 1,
  lastActivityAt: "2026-11-09T10:00:00.000Z",
  preview: { authorName: "", text: "Hi Roman, found you from search" },
  task: null,
  muted: false,
  pinned: false,
};
const team = [
  { id: "user-roman", name: "Roman Kovalenko", email: null, avatarUrl: null, jobTitle: null, isTalent: false },
  { id: "user-romana", name: "Romana Ivanyk", email: null, avatarUrl: null, jobTitle: null, isTalent: false },
];

// What the reader typed and which filter they picked; the mocked controls hand them to the page on mount.
let typed = "";
let picked = "all";
const listChatPeople = async () => team;
mock.module("@/api/chats", () => ({
  listChatPeople,
  listGroupPeople: listChatPeople,
  createDm: async () => ({ chat: { id: "x" } }),
}));
mock.module("sonner", () => ({ toast: { error: () => {} } }));
mock.module("react-router-dom", () => ({
  Navigate: () => null,
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => () => {},
  useLocation: () => ({ key: "k" }),
}));
mock.module("@/components/project/people-recents", () => ({
  usePeopleRecents: () => ({ rows: [romanDm], loaded: true, error: null, enabled: true, refresh: () => {} }),
  PeopleRecentRow: ({ row }: { row: Row }) => (
    <div data-full-row>
      {row.title} {row.preview.text}
    </div>
  ),
  PeopleRowMark: () => <i />,
  peopleRowTitle: (row: Row) => row.peer?.name ?? row.title,
}));
mock.module("@/components/recents/chat-row-actions", () => ({
  peopleRowHref: (row: Row) => `/chats/${row.id}`,
  peopleRowNavigateOptions: () => undefined,
}));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({ useMobileViewport: () => true }));
mock.module("@/components/shell/phone-dock-scrim", () => ({ PhoneDockScrim: () => null }));
mock.module("@/components/chats/NewPeopleChat", () => ({ NewPeopleChat: () => null }));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: { name: string }) => <i data-avatar={name} />,
}));
const passThrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
mock.module("@/components/ui", () => ({
  ...uiActual,
  Button: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void; "aria-label"?: string }) => (
    <button type="button" aria-label={rest["aria-label"]} onClick={onClick}>
      {children}
    </button>
  ),
  SidebarMenuSubItem: passThrough,
  SidebarMenuSubButton: passThrough,
  Empty: passThrough,
  EmptyDescription: passThrough,
  EmptyHeader: passThrough,
  EmptyTitle: passThrough,
  Input: ({ onChange }: { onChange: (event: { target: { value: string } }) => void }) => {
    useEffect(() => onChange({ target: { value: typed } }), [onChange]);
    return null;
  },
  Table: passThrough,
  TableBody: passThrough,
  ToggleGroup: ({ onValueChange }: { onValueChange: (value: string) => void }) => {
    useEffect(() => onValueChange(picked), [onValueChange]);
    return null;
  },
  ToggleGroupItem: passThrough,
}));

const { MessagesPage } = await import("./MessagesPage");

let root: Root | undefined;
let container: HTMLDivElement;
const render = async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<MessagesPage />);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};
const chatLinks = () => Array.from(container.querySelectorAll("a")).map((a) => a.textContent?.trim());
const personButtons = () =>
  Array.from(container.querySelectorAll("button[aria-label^='Message ']")).map((b) => b.getAttribute("aria-label"));

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  typed = "";
  picked = "all";
});

test("a phone search shows who matches, face and name only, each person once", async () => {
  typed = "rom";
  await render();
  expect(chatLinks()).toEqual(["Roman Kovalenko"]);
  expect(personButtons()).toEqual(["Message Romana Ivanyk"]);
  expect(container.textContent).not.toContain("found you from search");
  expect(container.querySelector("[data-full-row]")).toBeNull();
});

test("Unread narrows a phone search to chats; teammates without one are neither unread nor agents", async () => {
  typed = "rom";
  picked = "unread";
  await render();
  expect(chatLinks()).toEqual(["Roman Kovalenko"]);
  expect(personButtons()).toEqual([]);
});

test("without a search the phone list keeps its full rows", async () => {
  await render();
  expect(container.querySelector("[data-full-row]")?.textContent).toContain("found you from search");
  expect(personButtons()).toEqual([]);
});
