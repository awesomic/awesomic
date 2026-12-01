import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

let enabled = true;
let focused = true;
let visibility = "visible";
let heartbeat = () => {};
let cleared = 0;
const calls: string[] = [];
const withdrawn: string[] = [];
let pendingMark: (() => void) | undefined;
const state = { user: { id: "viewer" }, accessGeneration: 1 };
mock.module("@/stores/auth-store", () => ({ useAuthStore: (select: (s: typeof state) => unknown) => select(state) }));
mock.module("@/lib/chat-v1", () => ({ isChatV1Enabled: () => enabled }));
mock.module("@/api/chat-notifications", () => ({
  chatNotificationsApi: {
    presence: (id: string) => {
      calls.push(id);
      return new Promise<void>((resolve) => {
        pendingMark = resolve;
      });
    },
    clearPresence: async (id: string) => {
      withdrawn.push(id);
    },
  },
}));
const { useChatPresence } = await import("./use-chat-presence");
const { document, window } = parseHTML("<html><body><div id='app'></div></body></html>");
Object.defineProperty(document, "visibilityState", { get: () => visibility });
document.hasFocus = () => focused;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = ((callback: () => void) => {
  heartbeat = callback;
  return 1;
}) as unknown as typeof setInterval;
globalThis.clearInterval = (() => {
  cleared++;
}) as typeof clearInterval;
let root: Root | undefined;
const View = ({ id }: { id: string }) => {
  useChatPresence(id);
  return <div>Conversation without a bell</div>;
};
afterEach(() => {
  act(() => root?.unmount());
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
});
test("page heartbeat works without bell, only while focused and visible, and follows route/account", () => {
  const host = document.getElementById("app");
  if (!host) throw Error("missing host");
  root = createRoot(host);
  act(() => root?.render(<View id="group" />));
  expect(calls).toEqual(["group"]);
  focused = false;
  heartbeat();
  expect(calls).toHaveLength(1);
  focused = true;
  visibility = "hidden";
  heartbeat();
  expect(calls).toHaveLength(1);
  visibility = "visible";
  heartbeat();
  expect(calls).toEqual(["group", "group"]);
  act(() => root?.render(<View id="thread" />));
  expect(calls.at(-1)).toBe("thread");
  expect(cleared).toBe(1);
  state.accessGeneration++;
  act(() => root?.render(<View id="thread" />));
  expect(cleared).toBe(2);
  expect(calls).toHaveLength(4);
  enabled = false;
  act(() => root?.render(<View id="thread" />));
  expect(cleared).toBe(3);
  expect(calls).toHaveLength(4);
});

test("the mark is withdrawn at once on hide, app blur and leaving, and again after a late heartbeat", async () => {
  const host = document.getElementById("app");
  if (!host) throw Error("missing host");
  enabled = true;
  calls.length = 0;
  withdrawn.length = 0;
  root = createRoot(host);
  act(() => root?.render(<View id="chat" />));
  expect(calls).toEqual(["chat"]);
  const late = pendingMark;
  visibility = "hidden";
  document.dispatchEvent(new window.Event("visibilitychange"));
  expect(withdrawn).toEqual(["chat"]);
  document.dispatchEvent(new window.Event("visibilitychange"));
  expect(withdrawn).toEqual(["chat"]);
  // The heartbeat sent before hiding finishes after the withdraw: withdraw again.
  late?.();
  await Promise.resolve();
  await Promise.resolve();
  expect(withdrawn).toEqual(["chat", "chat"]);
  visibility = "visible";
  document.dispatchEvent(new window.Event("visibilitychange"));
  expect(calls).toEqual(["chat", "chat"]);
  focused = false;
  window.dispatchEvent(new window.Event("blur"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(withdrawn).toEqual(["chat", "chat", "chat"]);
  focused = true;
  window.dispatchEvent(new window.Event("focus"));
  expect(calls).toHaveLength(3);
  act(() => root?.unmount());
  root = undefined;
  expect(withdrawn).toEqual(["chat", "chat", "chat", "chat"]);
});
