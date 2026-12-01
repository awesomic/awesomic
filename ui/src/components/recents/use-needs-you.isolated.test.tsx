import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
let inboxCalls = 0;
mock.module("@/api/chats", () => ({
  getInbox: async () => {
    inboxCalls++;
    return { rows: [], needsYou: 0, byZone: { tasks: 0, messages: 0, messagesDot: 0 }, nextCursor: null };
  },
}));
mock.module("@/lib/chat-v1", () => ({ isChatV1Enabled: () => true }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { id: "u1" }, token: "token", accessGeneration: 1 }),
}));
class Source {
  static current: Source | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    Source.current = this;
  }
  close() {}
}
globalThis.EventSource = Source as unknown as typeof EventSource;
const { useNeedsYou } = await import("./use-needs-you");
const Probe = () => {
  useNeedsYou();
  return null;
};
let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});
const sendReady = () => Source.current?.onmessage?.({ data: JSON.stringify({ type: "connected", payload: {} }) });
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 350))));
test("the inbox loads once on the first connect and again only after a real reconnect", async () => {
  const { createElement } = await import("react");
  root = createRoot(document.body as unknown as Element);
  await act(async () => root?.render(createElement(Probe)));
  await settle();
  expect(inboxCalls).toBe(1);
  await act(async () => sendReady());
  await settle();
  expect(inboxCalls).toBe(1);
  await act(async () => {
    Source.current?.onerror?.();
    sendReady();
  });
  await settle();
  expect(inboxCalls).toBe(2);
});
