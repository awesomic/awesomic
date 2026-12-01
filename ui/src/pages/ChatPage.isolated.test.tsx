import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ChatDetail, Msg } from "@/api/chat-v1-types";

mock.module("@/components/chat-notify/use-chat-presence", () => ({ useChatPresence: () => {} }));
mock.module("@/components/chat-notify/ChatNotifyMenu", () => ({ ChatNotifyMenu: () => null }));
let enabled = true,
  calls = 0,
  denied = false;
let access = 1,
  viewer = "owner",
  hasOlder = false;
let deferred: Promise<{ messages: Msg[]; nextCursor: string | null }> | null = null;
let targetLoad = () => {};
let tracked = false;
// The sidebar list's rows, and a hold on the chat's own request so the loading frame can be seen.
let peopleRows: Record<string, unknown>[] = [];
let chatGate: Promise<void> | null = null;
const tabTitles: (string | null | undefined)[] = [];
let observers = 0;
let activityAt = "2026-10-28T10:00:00.000Z";
let hint: (event: { type: string; payload: Record<string, unknown> }) => void = () => {};
const chat: ChatDetail = {
  notify: { level: "all", isDefault: true },
  id: "chat",
  kind: "group_chat",
  title: "Design",
  teamId: "team",
  lastActivityAt: "2026-10-28T10:00:00.000Z",
  project: { id: "project", name: "Project" },
  parent: null,
  rootMessageId: null,
  dmPeer: null,
  faces: [],
  memberCount: 2,
  myRole: "owner",
  canEdit: true,
  canRunAgents: true,
  canManage: true,
  canModerate: true,
  seen: null,
};
const message: Msg = {
  id: "message",
  chatId: "chat",
  source: "person",
  author: { kind: "person", id: "peer", name: "Peer", avatarUrl: null },
  body: "Hello",
  mentions: [],
  createdAt: "2026-10-28T10:00:00Z",
  editedAt: null,
  deleted: false,
};
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { id: viewer, featureFlags: { chat_v1: enabled } }, accessGeneration: access }),
}));
mock.module("@/api/chats", () => ({
  getChat: async () => {
    calls++;
    if (chatGate) await chatGate;
    if (denied) throw new Error("removed");
    return { chat: { ...chat, lastActivityAt: activityAt } };
  },
  getChatMessages: async (_id: string, before?: string) =>
    before && deferred
      ? deferred
      : {
          messages: [{ ...message, body: viewer === "owner" ? "Hello" : "New account" }],
          nextCursor: hasOlder ? "older" : null,
        },
  deleteChatMessage: async () => {},
  editChatMessage: async () => ({ message }),
  getChatPins: async () => ({ messages: [], complete: true }),
  setChatMessagePin: async () => ({ message }),
}));
mock.module("@/stores/inbox-read-store", () => ({
  useInboxReadStore: { getState: () => ({ markReadEverywhere: async () => {} }) },
}));
mock.module("@/components/chats/use-chat-events", () => ({
  useChatEvents: (_enabled: boolean, callback: typeof hint) => {
    hint = callback;
    return true;
  },
}));
mock.module("@/components/recents/use-chat-target", () => ({
  useChatTarget: (_: unknown, load: () => void) => {
    targetLoad = load;
  },
}));
mock.module("@/components/thread/use-thread-param", () => ({
  useThreadParam: () => ({ threadId: null, openThread: () => {}, closeThread: () => {} }),
}));
mock.module("@/components/thread/ThreadView", () => ({ ThreadView: () => null }));
mock.module("@/components/run-card/RunCard", () => ({ RunCard: () => null }));
mock.module("@/components/chats/SeenLine", () => ({ SeenLine: () => null }));
mock.module("@/components/chats/ChatMembers", () => ({ ChatMembers: () => null }));
mock.module("@/components/chats/ConnectProjectDialog", () => ({ ConnectProjectDialog: () => null }));
mock.module("@/components/chats/GroupProjectChip", () => ({ GroupProjectChip: () => null }));
mock.module("@/components/chats/RenameGroupDialog", () => ({ RenameGroupDialog: () => null }));
mock.module("@/components/chats/pinned-messages", () => ({ PinnedHeaderButton: () => null }));
// The old stacked task editor: a tracked chat must not render it as a second title.
mock.module("@/components/task-header/TaskHeader", () => ({
  TaskHeader: () => <h1>Launch plan</h1>,
}));
mock.module("@/components/task-header/use-task-header", () => ({ useTaskHeader: () => ({ detail: null }) }));
mock.module("@/components/thread/use-page-thread-events", () => ({ usePageThreadEvents: () => {} }));
mock.module("@/components/task-header/TrackTaskAction", () => ({
  TaskChip: () => (tracked ? <button type="button">Needs review · Task · Daria</button> : null),
  TrackTaskDialog: () => null,
  useTrackTask: () => ({ available: false, busy: false, track: () => {} }),
}));
// The desktop More menu's task rows (status, Untrack) are covered in task-header.behavior.isolated.test.tsx.
mock.module("@/components/task-header/use-task-menu-items", () => ({
  useTaskMenuItems: () => ({
    items: tracked ? [{ key: "task-status", label: "Status", icon: () => null, onSelect: () => {} }] : [],
    dialog: null,
  }),
}));
mock.module("@/components/task/chat-menu", () => ({
  createChatMenuChoice: () => ({ choose: () => {}, handleCloseAutoFocus: () => {} }),
  ChatMenuDropdownItem: ({ item }: { item: { label: string } }) => <span>{item.label}</span>,
}));
mock.module("@/components/tabs/use-route-tab-title", () => ({
  useRouteTabTitle: (title: string | null | undefined) => {
    tabTitles.push(title);
  },
}));
mock.module("@/components/prompt/composer-mobile/ChatComposerFooter", () => ({
  ChatComposerFooter: ({ children }: { children?: ReactNode }) => <footer>{children}</footer>,
}));
mock.module("@/components/project/generation-byline", () => ({ ChatPersonAvatar: () => null }));
mock.module("@/components/chat/ChatConversationPanel", () => ({
  PeopleConversationPanel: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
mock.module("@/components/chat/message/ChatMessageList", () => ({
  ChatMessageList: ({ items }: { items: { message: Msg }[] }) => (
    <>
      {items.map((item) => (
        <p key={item.message.id}>{item.message.body}</p>
      ))}
    </>
  ),
}));
mock.module("@/components/project/people-recents", () => ({ usePeopleRecents: () => ({ rows: peopleRows }) }));
mock.module("@/components/prompt/composer-agent-chip/MessageComposer", () => ({
  MessageComposer: ({ disabled }: { disabled?: boolean }) => <textarea aria-label="Message" disabled={disabled} />,
}));
mock.module("@/components/prompt/composer-agent-chip/ChatComposer", () => ({
  ChatComposer: () => <textarea aria-label="Message" />,
}));
const block = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("@/components/ui", () => ({
  Button: ({ children, onClick, disabled }: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  Empty: block,
  EmptyContent: block,
  EmptyDescription: block,
  EmptyHeader: block,
  EmptyTitle: block,
  Dialog: () => null,
  DialogContent: block,
  DialogHeader: block,
  DialogTitle: block,
  Input: () => null,
  DropdownMenu: block,
  DropdownMenuContent: block,
  DropdownMenuItem: block,
  DropdownMenuTrigger: block,
  Popover: block,
  PopoverContent: block,
  PopoverTrigger: block,
  Skeleton: () => <span />,
}));
const { ChatPage } = await import("./ChatPage");
let root: Root | undefined;
let host: HTMLElement;
function setup() {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    IntersectionObserver: class {
      constructor() {
        observers++;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  window.document.hasFocus = () => false;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  host = window.document.getElementById("app") as HTMLElement;
  root = createRoot(host);
}
async function render() {
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/chats/chat"]}>
        <Routes>
          <Route path="/chats/:chatId" element={<ChatPage />} />
          <Route path="/recents" element={<p>Recents destination</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
}
afterEach(async () => {
  await act(async () => root?.unmount());
  enabled = true;
  denied = false;
  calls = 0;
  access = 1;
  viewer = "owner";
  hasOlder = false;
  deferred = null;
  tracked = false;
  tabTitles.length = 0;
  peopleRows = [];
  chatGate = null;
});
test("flag off redirects to Recents without chat reads", async () => {
  enabled = false;
  setup();
  await render();
  expect(host.textContent).toContain("Recents destination");
  expect(calls).toBe(0);
});
test("a tracked group on a desktop has no header chip: its status is a More-menu row, with no second title", async () => {
  tracked = true;
  setup();
  await render();
  const headings = [...host.querySelectorAll("h1")].map((node) => node.textContent);
  expect(headings).toEqual(["# Design"]);
  expect(host.querySelector("header")?.textContent).not.toContain("Needs review · Task · Daria");
  expect(host.querySelector("header")?.textContent).toContain("Status");
  expect(host.textContent).not.toContain("Launch plan");
  expect(tabTitles.at(-1)).toBe("# Design");
});
test("while the chat loads, its header and tab already show the name from the sidebar and the composer is disabled", async () => {
  peopleRows = [{ id: "chat", kind: "group_chat", title: "Design", memberCount: 2 }];
  let release = () => {};
  chatGate = new Promise((resolve) => {
    release = resolve;
  });
  setup();
  await render();
  expect(host.querySelector("main")?.getAttribute("aria-busy")).toBe("true");
  expect([...host.querySelectorAll("h1")].map((node) => node.textContent)).toEqual(["# Design"]);
  expect(host.querySelector('[aria-label="Loading messages"]')).not.toBeNull();
  expect(host.querySelector("textarea")?.hasAttribute("disabled")).toBe(true);
  expect(tabTitles.at(-1)).toBe("# Design");
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(host.querySelector('[aria-label="Loading messages"]')).toBeNull();
  expect(host.textContent).toContain("Hello");
  expect([...host.querySelectorAll("h1")].map((node) => node.textContent)).toEqual(["# Design"]);
  expect(tabTitles.at(-1)).toBe("# Design");
});
test("a chat missing from the sidebar loads behind placeholders and leaves the tab as it is", async () => {
  let release = () => {};
  chatGate = new Promise((resolve) => {
    release = resolve;
  });
  setup();
  await render();
  expect(host.querySelector("main")?.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelectorAll("h1")).toHaveLength(0);
  expect(tabTitles.every((title) => !title)).toBe(true);
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(tabTitles.at(-1)).toBe("# Design");
});
test("every activity hint refetches even when timestamps match", async () => {
  setup();
  await render();
  expect(host.textContent).toContain("Hello");
  const before = calls;
  await act(async () => {
    hint({ type: "chat_activity", payload: { chatId: "chat", lastActivityAt: "same" } });
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await act(async () => {
    hint({ type: "chat_activity", payload: { chatId: "chat", lastActivityAt: "same" } });
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(calls).toBe(before + 2);
});
test("the first connect leaves the chat alone, a real reconnect reloads it", async () => {
  setup();
  await render();
  const before = calls;
  await act(async () => {
    hint({ type: "connected", payload: {} });
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(calls).toBe(before);
  await act(async () => {
    hint({ type: "reconnected", payload: {} });
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(calls).toBe(before + 1);
});
test("a newer activity cursor restarts the read acknowledgement even with the same messages", async () => {
  setup();
  await render();
  const before = observers;
  activityAt = "2026-10-28T11:00:00.000Z";
  await act(async () => {
    hint({ type: "chat_activity", payload: { chatId: "chat", lastActivityAt: activityAt } });
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(observers).toBeGreaterThan(before);
  activityAt = "2026-10-28T10:00:00.000Z";
});
test("revoked access clears private conversation and shows clean state", async () => {
  setup();
  await render();
  denied = true;
  await act(async () => {
    hint({ type: "chat_member", payload: { chatId: "chat" } });
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(host.textContent).toContain("no longer have access");
  expect(host.textContent).not.toContain("Hello");
});
test("linked pagination discards deferred messages after a same-chat account/access change", async () => {
  setup();
  hasOlder = true;
  await render();
  let resolve!: (page: { messages: Msg[]; nextCursor: string | null }) => void;
  deferred = new Promise((done) => {
    resolve = done;
  });
  await act(async () => targetLoad());
  viewer = "other";
  access++;
  await render();
  await act(async () => {
    resolve({
      messages: [{ ...message, id: "private-old", body: "Previous account private message" }],
      nextCursor: null,
    });
    await Promise.resolve();
  });
  expect(host.textContent).toContain("New account");
  expect(host.textContent).not.toContain("Previous account private message");
  expect(host.textContent).not.toContain("Could not load the linked message");
});
test("stale linked rejection cannot set error or clear a newer pagination loading state", async () => {
  setup();
  hasOlder = true;
  await render();
  let reject!: (reason: Error) => void;
  deferred = new Promise((_, fail) => {
    reject = fail;
  });
  await act(async () => targetLoad());
  access++;
  await render();
  let resolveNew!: (page: { messages: Msg[]; nextCursor: string | null }) => void;
  deferred = new Promise((done) => {
    resolveNew = done;
  });
  await act(async () => targetLoad());
  await act(async () => {
    reject(new Error("old account denied"));
    await Promise.resolve();
  });
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent === "Load older messages");
  expect(button?.hasAttribute("disabled")).toBe(true);
  expect(host.textContent).not.toContain("Could not load the linked message");
  await act(async () => {
    resolveNew({ messages: [], nextCursor: null });
    await Promise.resolve();
  });
});
