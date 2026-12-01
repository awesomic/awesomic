import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Row } from "@/api/chat-v1-types";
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

const dm = (id: string, name: string): Row => ({
  id,
  kind: "dm",
  title: name,
  project: null,
  parent: null,
  peer: { id: `user-${id}`, name, avatarUrl: null },
  state: null,
  unread: false,
  unreadCount: 0,
  lastActivityAt: "2026-11-09T10:00:00.000Z",
  preview: { authorName: "", text: "hi" },
  task: null,
  muted: false,
  pinned: true,
});
const rows = [dm("roman", "Roman Kovalenko")];
const team = [
  // Roman already has a direct message; Romana does not.
  { id: "user-roman", name: "Roman Kovalenko", email: null, avatarUrl: null, jobTitle: null, isTalent: false },
  { id: "user-romana", name: "Romana Ivanyk", email: null, avatarUrl: null, jobTitle: null, isTalent: false },
];

const listChatPeople = async () => team;
mock.module("@/api/chats", () => ({
  listChatPeople,
  listGroupPeople: listChatPeople,
  createDm: async () => ({ chat: { id: "x" } }),
}));
mock.module("sonner", () => ({ toast: { error: () => {} } }));
const navigations: string[] = [];
let sheetCloses = 0;
mock.module("react-router-dom", () => ({
  useNavigate: () => (to: string) => navigations.push(to),
  useLocation: () => ({ key: "k", pathname: "/messages" }),
}));
mock.module("@/components/project/people-recents", () => ({
  usePeopleRecents: () => ({ rows, loaded: true, error: null }),
}));
mock.module("@/components/project/PersonalPinnedRail", () => ({
  PersonalPinnedRail: () => <li data-section="Pinned">Roman Kovalenko</li>,
}));
mock.module("@/components/chats/NewPeopleChat", () => ({ NewPeopleChat: () => <span>New chat</span> }));
mock.module("@/components/project/rail-section-header", () => ({
  RailSectionHeader: ({ label }: { label: string }) => <h3 data-section={label}>{label}</h3>,
}));
mock.module("@/components/project/personal-sidebar-view", () => ({
  PeopleRailRow: ({ row }: { row: Row }) => <li data-chat={row.peer?.name ?? row.title}>{row.title}</li>,
  RailAction: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <li>
      <button type="button" onClick={onClick}>
        {children}
      </button>
    </li>
  ),
  RailMessage: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
  RailSkeleton: () => <li />,
}));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: { name: string }) => <i data-avatar={name} />,
}));
const passThrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
mock.module("@/components/ui", () => ({
  ...uiActual,
  SidebarMenuItem: passThrough,
  SidebarMenuSub: passThrough,
  SidebarMenuSubItem: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
  SidebarMenuSubButton: passThrough,
  useCloseSidebarForNavigation: () => () => {
    sheetCloses += 1;
  },
}));
mock.module("@/components/ui/collapsible", () => ({ Collapsible: passThrough, CollapsibleContent: passThrough }));

const { PersonalMessagesRail } = await import("./PersonalMessagesRail");

let root: Root | undefined;
let container: HTMLDivElement;
const render = async (query: string) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<PersonalMessagesRail query={query} peopleEnabled onPersonOpened={() => {}} />);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};
const sections = () => Array.from(container.querySelectorAll("[data-section]")).map((el) => el.dataset.section);
const people = () =>
  [
    ...Array.from(container.querySelectorAll("[data-chat]")).map((el) => el.dataset.chat),
    ...Array.from(container.querySelectorAll("button[aria-label^='Message ']")).map((el) =>
      el.getAttribute("aria-label")?.replace("Message ", ""),
    ),
  ].sort();

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

test("a search lists each matching person once, under Direct messages only", async () => {
  await render("rom");
  expect(sections()).toEqual(["Direct messages"]);
  expect(people()).toEqual(["Romana Ivanyk", "Roman Kovalenko"].sort());
});

test("without a search, Pinned and Recents are back", async () => {
  await render("");
  expect(sections()).toEqual(["Pinned", "Recents", "Direct messages"]);
});

test("All chats opens the chats list and closes the sheet", async () => {
  navigations.length = 0;
  sheetCloses = 0;
  await render("");
  const button = Array.from(container.querySelectorAll("button")).find((el) => el.textContent === "All chats");
  expect(button).toBeDefined();
  await act(async () => button?.click());
  expect(navigations).toHaveLength(1);
  expect(sheetCloses).toBe(1);
});
