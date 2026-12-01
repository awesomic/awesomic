import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, cloneElement, createContext, type ReactElement, type ReactNode, useContext, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Msg } from "@/api/chat-v1-types";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const ana = { id: "ana", name: "Ana", avatarUrl: null };
const personMessage: Msg = {
  id: "m1",
  chatId: "chat",
  source: "person",
  author: { kind: "person", ...ana },
  body: "Hello",
  mentions: [],
  createdAt: "2026-10-28T10:00:00Z",
  deleted: false,
  editedAt: null,
} as unknown as Msg;
const agentMessage = {
  ...personMessage,
  id: "m2",
  source: "agent",
  author: { kind: "agent", provider: "codex", model: "gpt" },
} as unknown as Msg;
const members = mock(async (_id: string) => ({
  members: [{ id: "ana", name: "Ana", avatarUrl: null, jobTitle: "Designer", isTalent: false, role: "owner" }],
}));
const createDm = mock(async (_userId: string) => ({ chat: { id: "dm-ana" } }));
const navigate = mock((_path: string) => {});
const toastError = mock((_message: string) => {});
let viewer = "roman";
let roster = [{ id: "ana", name: "Ana", email: "ana@somic.local", avatarUrl: null }];
mock.module("@/api/chats", () => ({
  getChatMembers: members,
  createDm,
  getChatMessages: async () => ({ messages: [personMessage], nextCursor: null }),
}));
mock.module("@/api/chat-agent", () => ({ getThreadTimeline: async () => ({ items: [] }) }));
mock.module("sonner", () => ({ toast: { error: toastError, success: () => {} } }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: { user: { id: string } }) => unknown) => select({ user: { id: viewer } }),
}));
mock.module("@/hooks/use-teammates", () => ({ useTeamRoster: () => roster }));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({ useMobileViewport: () => false }));
mock.module("react-router-dom", () => ({ useNavigate: () => navigate }));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: { name: string }) => <i data-avatar={name} />,
}));
mock.module("@/components/project/chat-status-marker", () => ({ ChatProviderLogo: () => <i data-agent-logo="" /> }));
mock.module("@/components/chat/assistant-markdown", () => ({
  AssistantMarkdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
mock.module("@/components/chat/UserMessageContent", () => ({ MessageAttachmentGroup: () => null }));
const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
const Overlay = createContext({ open: false, onOpenChange: (_open: boolean) => {} });
type OpenableProps = { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode };
const Openable = ({ open, onOpenChange, children }: OpenableProps) => {
  const [own, setOwn] = useState(false);
  const value = open === undefined || !onOpenChange ? { open: own, onOpenChange: setOwn } : { open, onOpenChange };
  return <Overlay.Provider value={value}>{children}</Overlay.Provider>;
};
const OpenContent = ({ children }: { children?: ReactNode }) =>
  useContext(Overlay).open ? <div role="dialog">{children}</div> : null;
const OpenTrigger = ({ children }: { children: ReactElement<{ onClick?: () => void }> }) => {
  const { onOpenChange } = useContext(Overlay);
  return cloneElement(children, { onClick: () => onOpenChange(true) });
};
mock.module("@/components/ui", () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span data-badge="">{children}</span>,
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: { children?: ReactNode; variant?: string; size?: string } & Record<string, unknown>) => (
    <button {...props}>{children}</button>
  ),
  Popover: Openable,
  PopoverContent: OpenContent,
  PopoverTrigger: OpenTrigger,
  Drawer: Openable,
  DrawerContent: OpenContent,
  DrawerTitle: Box,
  DrawerTrigger: OpenTrigger,
  DropdownMenu: Box,
  DropdownMenuContent: Box,
  DropdownMenuTrigger: Box,
  DropdownMenuItem: Box,
  DropdownMenuSeparator: Box,
  Separator: () => null,
}));
const { PersonCard } = await import("./PersonCard");
const { ChatMessage } = await import("@/components/chat/message/ChatMessage");
const { ChatPreview } = await import("@/components/recents/ChatPreview");

let root: Root | undefined;
let container: HTMLDivElement;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const render = async (node: ReactNode) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
    await flush();
  });
};
const click = async (button: Element | null | undefined) => {
  if (!button) throw Error("Missing button");
  await act(async () => {
    (button as HTMLButtonElement).click();
    await flush();
  });
};
const button = (text: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);
const openCard = (dmPeerId: string | null = null) =>
  render(
    <PersonCard person={ana} chatId="chat" dmPeerId={dmPeerId}>
      Ana
    </PersonCard>,
  ).then(() => click(container.querySelector("[data-person-card-trigger]")));

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  viewer = "roman";
  roster = [{ id: "ana", name: "Ana", email: "ana@somic.local", avatarUrl: null }];
  for (const fn of [members, createDm, navigate, toastError]) fn.mockClear();
});

test("the card loads the chat roster when opened and shows name, title, role and team email", async () => {
  await render(
    <PersonCard person={ana} chatId="chat">
      Ana
    </PersonCard>,
  );
  expect(members).not.toHaveBeenCalled();
  await click(container.querySelector("[data-person-card-trigger]"));
  expect(members).toHaveBeenCalledWith("chat");
  const card = container.querySelector("[data-person-card]");
  if (!card) throw Error("Missing card");
  expect(card.textContent).toContain("Ana");
  expect(card.textContent).toContain("Designer");
  expect(card.querySelector("[data-badge]")?.textContent).toBe("Owner");
  expect(card.querySelector("a")?.getAttribute("href")).toBe("mailto:ana@somic.local");
});

test("a person outside the viewer's team shows no email", async () => {
  roster = [];
  await openCard();
  expect(container.querySelector("[data-person-card] a")).toBeNull();
});

test("Message opens or creates the DM and navigates to it", async () => {
  await openCard();
  await click(button("Message"));
  expect(createDm).toHaveBeenCalledWith("ana");
  expect(navigate).toHaveBeenCalledWith("/chats/dm-ana");
  expect(container.querySelector("[data-person-card]")).toBeNull();
});

test("a failed DM shows an error toast and keeps the card open", async () => {
  createDm.mockImplementationOnce(async () => {
    throw new Error("forbidden");
  });
  await openCard();
  await click(button("Message"));
  expect(toastError).toHaveBeenCalledWith("Could not open a chat with Ana");
  expect(navigate).not.toHaveBeenCalled();
  expect(container.querySelector("[data-person-card]")).not.toBeNull();
});

test("no Message for yourself", async () => {
  viewer = "ana";
  await openCard();
  expect(container.querySelector("[data-person-card]")).not.toBeNull();
  expect(button("Message")).toBeUndefined();
});

test("no Message and no role inside the DM with that person", async () => {
  await openCard("ana");
  expect(button("Message")).toBeUndefined();
  expect(container.querySelector("[data-badge]")).toBeNull();
});

test("a person's message in a chat gets the trigger; an agent's does not", async () => {
  await render(
    <>
      <ChatMessage message={personMessage} viewerId="roman" chatId="chat" readOnly />
      <ChatMessage message={agentMessage} viewerId="roman" chatId="chat" readOnly />
    </>,
  );
  const triggers = container.querySelectorAll("[data-person-card-trigger]");
  expect(triggers.length).toBe(1);
  expect(triggers[0]?.textContent).toBe("Ana");
  // The feed row's avatar sits in its own column; the name is the one trigger.
  expect(container.querySelector("[data-avatar]")).not.toBeNull();
});

test("the read-only Recents preview has no trigger", async () => {
  await render(<ChatPreview chatId="chat" kind="dm" />);
  expect(container.textContent).toContain("Ana");
  expect(container.querySelector("[data-person-card-trigger]")).toBeNull();
});
