import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Msg } from "@/api/chat-v1-types";

const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
const msg = (id: string, pinAt?: string): Msg =>
  ({
    id,
    chatId: "chat-a",
    source: "person",
    body: id,
    deleted: false,
    ...(pinAt ? { pin: { byUserId: "u2", byName: "Daria", at: pinAt } } : {}),
  }) as unknown as Msg;
type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void };
const pinCalls: { messageId: string; pinned: boolean; pending: Pending }[] = [];
const listCalls: Pending[] = [];
const deferred = (sink: Pending[] | ((p: Pending) => void)) =>
  new Promise((resolve, reject) => (Array.isArray(sink) ? sink.push({ resolve, reject }) : sink({ resolve, reject })));
mock.module("@/api/chats", () => ({
  getChatPins: () => deferred(listCalls),
  setChatMessagePin: (_chatId: string, messageId: string, pinned: boolean) =>
    deferred((pending) => pinCalls.push({ messageId, pinned, pending })),
}));
const { useChatPins } = await import("./use-chat-pins");
const { overlayPins } = await import("./pin-state");
let latest: ReturnType<typeof useChatPins> | null = null;
let errors = 0;
const onError = () => {
  errors++;
};
function Probe({ chatId }: { chatId: string }) {
  latest = useChatPins(chatId, { id: "me", name: "Olivia" }, onError);
  return null;
}
let root: Root | null = null;
const render = (chatId: string) => act(() => root?.render(<Probe chatId={chatId} />));
const hook = () => {
  if (!latest) throw new Error("hook not mounted");
  return latest;
};
const mount = async () => {
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  root = createRoot(container);
  await render("chat-a");
};
const settle = (pending: Pending | undefined, value: unknown) => act(async () => pending?.resolve(value));
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  latest = null;
  errors = 0;
  pinCalls.length = 0;
  listCalls.length = 0;
});

test("pinning shows at once as the viewer's pin and keeps the server's answer", async () => {
  await mount();
  const message = msg("m1");
  act(() => {
    void hook().toggle(message);
  });
  expect(hook().pins.map((m) => [m.id, m.pin?.byName])).toEqual([["m1", "Olivia"]]);
  expect(pinCalls.map(({ messageId, pinned }) => [messageId, pinned])).toEqual([["m1", true]]);
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  expect(hook().pins[0]?.pin).toEqual({ byUserId: "u2", byName: "Daria", at: "2026-11-03T10:00:00.000Z" });
  expect(errors).toBe(0);
});

test("a failed unpin puts the pin back and reports once", async () => {
  await mount();
  const pinned = msg("m1", "2026-11-03T10:00:00.000Z");
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: [pinned], complete: true });
  act(() => {
    void hook().toggle(pinned);
  });
  expect(hook().pins).toEqual([]);
  await act(async () => pinCalls[0]?.pending.reject(new Error("offline")));
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
  expect(errors).toBe(1);
});

test("a failed pin takes the pin back, reports once, and a retry pins", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: [], complete: true });
  const message = msg("m1");
  act(() => {
    void hook().toggle(message);
  });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
  await act(async () => pinCalls[0]?.pending.reject(new Error("offline")));
  expect(hook().pins).toEqual([]);
  expect(errors).toBe(1);
  act(() => {
    void hook().toggle(message);
  });
  await settle(pinCalls[1]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
  expect(errors).toBe(1);
});

test("a pin from the previous release's worker unpins, and its list without `complete` is whole", async () => {
  await mount();
  const legacy = {
    ...msg("m1"),
    pinned: { at: "2026-11-03T10:00:00.000Z", byId: "u2", byName: "Daria" },
  } as unknown as Msg;
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: [legacy] });
  expect(hook().view.complete).toBe(true);
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
  act(() => {
    void hook().toggle(legacy);
  });
  expect(pinCalls.map(({ messageId, pinned }) => [messageId, pinned])).toEqual([["m1", false]]);
  expect(hook().pins).toEqual([]);
  await settle(pinCalls[0]?.pending, { message: msg("m1") });
  expect(hook().pins).toEqual([]);
  expect(errors).toBe(0);
});

test("a previous-release list at its 50-pin cap is not taken as every pin", async () => {
  await mount();
  const legacy = (id: string) =>
    ({ ...msg(id), pinned: { at: "2026-11-03T10:00:00.000Z", byId: "u2", byName: "Daria" } }) as unknown as Msg;
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: Array.from({ length: 50 }, (_, i) => legacy(`m${i}`)) });
  expect(hook().view.complete).toBe(false);
});

test("a list read that started before a toggle cannot undo it", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  act(() => {
    void hook().toggle(msg("m2"));
  });
  await settle(listCalls[0], { messages: [], complete: true });
  expect(hook().pins.map((m) => m.id)).toEqual(["m2"]);
});

test("another chat starts empty and ignores the old chat's answers", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await render("chat-b");
  await settle(listCalls[0], { messages: [msg("m1", "2026-11-03T10:00:00.000Z")], complete: true });
  expect(hook().pins).toEqual([]);
});

test("a second toggle of a message is ignored while its first request is open", async () => {
  await mount();
  const message = msg("m1");
  act(() => {
    void hook().toggle(message);
  });
  act(() => {
    void hook().toggle(message);
  });
  expect(pinCalls).toHaveLength(1);
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
});

test("a list read that was open while a toggle settled is dropped", async () => {
  await mount();
  act(() => {
    void hook().toggle(msg("m1"));
  });
  act(() => {
    void hook().reload();
  });
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  // The read started before the pin was saved and answers without it.
  await settle(listCalls[0], { messages: [], complete: true });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
});

test("a toggle settling after leaving its chat leaves the next chat's list read alone", async () => {
  await mount();
  act(() => {
    void hook().toggle(msg("m1"));
  });
  await render("chat-b");
  act(() => {
    void hook().reload();
  });
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  await settle(listCalls[0], { messages: [msg("b1", "2026-11-03T09:00:00.000Z")], complete: true });
  expect(hook().pins.map((m) => m.id)).toEqual(["b1"]);
});

test("coming back to a chat while its toggle is open still ignores a second toggle", async () => {
  await mount();
  act(() => {
    void hook().toggle(msg("m1"));
  });
  await render("chat-b");
  await render("chat-a");
  act(() => {
    void hook().toggle(msg("m1", "2026-11-03T10:00:00.000Z"));
  });
  expect(pinCalls).toHaveLength(1);
});

test("a list read dropped for an open toggle is read again once the toggle settles", async () => {
  await mount();
  act(() => {
    void hook().toggle(msg("m1"));
  });
  await render("chat-b");
  await render("chat-a");
  act(() => {
    void hook().reload();
  });
  const existing = [msg("p2", "2026-11-03T09:00:00.000Z"), msg("p1", "2026-11-03T08:00:00.000Z")];
  await settle(listCalls[0], { messages: existing, complete: true });
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  expect(listCalls).toHaveLength(2);
  await settle(listCalls[1], { messages: [msg("m1", "2026-11-03T10:00:00.000Z"), ...existing], complete: true });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1", "p2", "p1"]);
});

test("the chat's first list read, dropped by a toggle that started before it answered, is read again", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  act(() => {
    void hook().toggle(msg("m1"));
  });
  const existing = [msg("p1", "2026-11-03T08:00:00.000Z")];
  await settle(listCalls[0], { messages: existing, complete: true });
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  expect(listCalls).toHaveLength(2);
  await settle(listCalls[1], { messages: [msg("m1", "2026-11-03T10:00:00.000Z"), ...existing], complete: true });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1", "p1"]);
});

test("a list read answering after the toggle settled is replaced by a fresh read", async () => {
  await mount();
  act(() => {
    void hook().toggle(msg("m1"));
  });
  await render("chat-b");
  await render("chat-a");
  act(() => {
    void hook().reload();
  });
  const existing = [msg("p1", "2026-11-03T08:00:00.000Z")];
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  await settle(listCalls[0], { messages: existing, complete: true });
  expect(listCalls).toHaveLength(2);
  await settle(listCalls[1], { messages: [msg("m1", "2026-11-03T10:00:00.000Z"), ...existing], complete: true });
  expect(hook().pins.map((m) => m.id)).toEqual(["m1", "p1"]);
});

test("a failed first read marks the list unknown until a read succeeds", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await act(async () => listCalls[0]?.reject(new Error("offline")));
  expect(hook().failed).toBe(true);
  expect(hook().pins).toEqual([]);
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[1], { messages: [msg("p1", "2026-11-03T08:00:00.000Z")], complete: true });
  expect(hook().failed).toBe(false);
  expect(hook().pins.map((m) => m.id)).toEqual(["p1"]);
});

test("a failed read after a successful one keeps the list but marks it unknown and not whole", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: [msg("p1", "2026-11-03T08:00:00.000Z")], complete: true });
  act(() => {
    void hook().reload();
  });
  await act(async () => listCalls[1]?.reject(new Error("offline")));
  expect(hook().failed).toBe(true);
  expect(hook().view.complete).toBe(false);
  expect(hook().pins.map((m) => m.id)).toEqual(["p1"]);
});

test("a pin by another member stays visible when the refresh after an empty read fails, until a retry reads it", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: [], complete: true });
  expect(hook().failed).toBe(false);
  // Another member pins m1: the feed row arrives pinned and the activity refresh of the list fails.
  const remotePin = msg("m1", "2026-11-03T10:00:00.000Z");
  act(() => {
    void hook().reload();
  });
  await act(async () => listCalls[1]?.reject(new Error("offline")));
  expect(hook().failed).toBe(true);
  expect(overlayPins([remotePin], hook().view)[0]?.pin?.byName).toBe("Daria");
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[2], { messages: [remotePin], complete: true });
  expect(hook().failed).toBe(false);
  expect(hook().view.complete).toBe(true);
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
});

test("a failed read replaced by a newer read does not mark the list unknown", async () => {
  await mount();
  act(() => {
    void hook().reload();
    void hook().reload();
  });
  await settle(listCalls[1], { messages: [], complete: true });
  await act(async () => listCalls[0]?.reject(new Error("offline")));
  expect(hook().failed).toBe(false);
  expect(hook().view.complete).toBe(true);
});

test("a read failing while a toggle is open leaves the list known; the read after the toggle decides", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await settle(listCalls[0], { messages: [], complete: true });
  act(() => {
    void hook().reload();
  });
  act(() => {
    void hook().toggle(msg("m1"));
  });
  await act(async () => listCalls[1]?.reject(new Error("offline")));
  expect(hook().failed).toBe(false);
  await settle(pinCalls[0]?.pending, { message: msg("m1", "2026-11-03T10:00:00.000Z") });
  expect(listCalls).toHaveLength(3);
  await settle(listCalls[2], { messages: [msg("m1", "2026-11-03T10:00:00.000Z")], complete: true });
  expect(hook().failed).toBe(false);
  expect(hook().pins.map((m) => m.id)).toEqual(["m1"]);
});

test("another chat does not inherit a failed read", async () => {
  await mount();
  act(() => {
    void hook().reload();
  });
  await act(async () => listCalls[0]?.reject(new Error("offline")));
  expect(hook().failed).toBe(true);
  await render("chat-b");
  expect(hook().failed).toBe(false);
});
