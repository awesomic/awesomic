import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, cloneElement, createContext, type ReactElement, type ReactNode, useContext, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Msg } from "@/api/chat-v1-types";

const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({ useMobileViewport: () => false }));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: { name: string }) => <i data-avatar={name} />,
}));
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
  Separator: () => null,
}));
const { PinnedHeaderButton } = await import("./pinned-messages");

const pinned = {
  id: "p1",
  chatId: "chat",
  source: "person",
  author: { kind: "person", id: "ana", name: "Ana", avatarUrl: null },
  body: "Hello",
  createdAt: "2026-11-03T08:00:00.000Z",
  deleted: false,
  pin: { byUserId: "ana", byName: "Ana", at: "2026-11-03T08:00:00.000Z" },
} as unknown as Msg;
let root: Root | null = null;
const show = (pins: readonly Msg[], failed: boolean, onRetry: () => void = () => {}) => {
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  root ??= createRoot(container);
  act(() =>
    root?.render(
      <PinnedHeaderButton
        pins={pins}
        complete
        failed={failed}
        onOpen={() => {}}
        onUnpin={() => {}}
        onRetry={onRetry}
      />,
    ),
  );
};
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  ) as HTMLButtonElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

test("hides while the list is read and empty", () => {
  show([], false);
  expect(document.querySelector("button")).toBeNull();
});

test("shows the pinned count once pins are listed", () => {
  show([pinned], false);
  expect(button("Pinned messages, 1")).toBeDefined();
});

test("after a failed read it stays without a count, reads the list again when opened, and offers a retry", () => {
  const onRetry = mock(() => {});
  show([], true, onRetry);
  const trigger = button("Pinned messages");
  expect(trigger?.textContent).toBe("");
  act(() => trigger?.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Couldn't load pinned messages.");
  act(() => button("Try again")?.click());
  expect(onRetry).toHaveBeenCalledTimes(2);
});

test("a failed refresh over a cached list keeps its pins, drops the count, and offers a retry", () => {
  const onRetry = mock(() => {});
  show([pinned], true, onRetry);
  const trigger = button("Pinned messages");
  expect(trigger?.textContent).toBe("");
  act(() => trigger?.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
  const list = document.querySelector("[role=dialog]")?.textContent ?? "";
  expect(list).toContain(pinned.body);
  expect(list).toContain("Couldn't load pinned messages.");
  act(() => button("Try again")?.click());
  expect(onRetry).toHaveBeenCalledTimes(2);
});

test("a pinned message whose author deleted their account reads as a former member, not the agent", () => {
  show([{ ...pinned, author: null } as Msg], false);
  act(() => button("Pinned messages, 1")?.click());
  const list = document.querySelector("[role=dialog]")?.textContent ?? "";
  expect(list).toContain("Former member");
  expect(list).not.toContain("Agent");
  expect(button("Unpin Former member's message")).toBeDefined();
  expect(document.querySelector("[data-avatar]")?.getAttribute("data-avatar")).toBe("Former member");
});

test("an agent's pinned message still reads as the agent", () => {
  show([{ ...pinned, source: "agent", author: null } as Msg], false);
  act(() => button("Pinned messages, 1")?.click());
  expect(button("Unpin Agent's message")).toBeDefined();
  expect(document.querySelector("[data-avatar]")?.getAttribute("data-avatar")).toBe("Agent");
});

test("a read that then finds nothing pinned hides the button and closes the list", () => {
  show([], true);
  act(() => button("Pinned messages")?.click());
  expect(document.querySelector("[role=dialog]")).not.toBeNull();
  show([], false);
  expect(document.querySelector("button")).toBeNull();
  show([pinned], false);
  expect(document.querySelector("[role=dialog]")).toBeNull();
});
