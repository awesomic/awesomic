import { expect, mock, test } from "bun:test";

let notify: (event: { type: string; payload: Record<string, unknown> }) => void = () => {};
let calls = 0;
let subscriptions = 0;
let closes = 0;
mock.module("../../api/chat-events", () => ({
  subscribeUserChatEvents: (_: string, listener: typeof notify) => {
    notify = listener;
    subscriptions++;
    return () => {
      closes++;
    };
  },
}));
let listing: () => Promise<{ agents: unknown[]; groups: unknown[]; direct: unknown[] }> = async () => ({
  agents: [],
  groups: [],
  direct: [],
});
// Keep the rest of the real API: this lane shares one process with sibling chat suites.
const realChats = { ...(await import("../../api/chats")) };
mock.module("../../api/chats", () => ({
  ...realChats,
  listChats: async () => {
    calls++;
    return listing();
  },
}));
Object.assign(globalThis, { window: new EventTarget() });
const { subscribePeopleRecents, getPeopleRecentsSnapshot } = await import("./people-recents-store");
const settle = () => new Promise((resolve) => setTimeout(resolve, 350));
const connect = () => notify({ type: "connected", payload: {} });
test("rail and page share a fetch, ignore unrelated events and debounce relevant bursts", async () => {
  const a = subscribePeopleRecents("user:1", "token", () => {});
  const b = subscribePeopleRecents("user:1", "token", () => {});
  connect();
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(subscriptions).toBe(1);
  notify({ type: "work_item_changed", payload: {} });
  await settle();
  expect(calls).toBe(1);
  for (let i = 0; i < 5; i++) notify({ type: "chat_activity", payload: {} });
  await settle();
  expect(calls).toBe(2);
  expect(getPeopleRecentsSnapshot().key).toBe("user:1");
  a();
  expect(closes).toBe(0);
  b();
  expect(closes).toBe(1);
  expect(getPeopleRecentsSnapshot().rows).toEqual([]);
});

test("a failed refresh keeps the last answered rows and their time, so a confirmed pin does not vanish", async () => {
  const pinned = { id: "g", kind: "group_chat", pinned: true, unread: false };
  listing = async () => ({ agents: [], groups: [pinned], direct: [] });
  const release = subscribePeopleRecents("user:2", "token", () => {});
  connect();
  await settle();
  const answered = getPeopleRecentsSnapshot();
  expect(answered.rows.map((row) => row.id)).toEqual(["g"]);
  expect(answered.error).toBe(false);
  listing = async () => {
    throw new Error("network");
  };
  notify({ type: "chat_activity", payload: {} });
  await settle();
  const failed = getPeopleRecentsSnapshot();
  expect(failed.error).toBe(true);
  expect(failed.rows.map((row) => row.id)).toEqual(["g"]);
  expect(failed.requestedAt).toBe(answered.requestedAt);
  release();
});

test("a cookie-only session (no token) still loads the list, without a live stream", async () => {
  const pinned = { id: "c", kind: "group_chat", pinned: false, unread: false };
  listing = async () => ({ agents: [], groups: [pinned], direct: [] });
  const before = { calls, subscriptions };
  const release = subscribePeopleRecents("user:3", null, () => {});
  await settle();
  expect(calls).toBe(before.calls + 1);
  expect(subscriptions).toBe(before.subscriptions);
  expect(getPeopleRecentsSnapshot().rows.map((row) => row.id)).toEqual(["c"]);
  release();
});

test("a token that arrives after a cookie-only start opens the stream once and closes it with the last listener", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const before = { subscriptions, closes };
  const cookieOnly = subscribePeopleRecents("user:4:1", null, () => {});
  expect(subscriptions).toBe(before.subscriptions);
  // The hook's key changes with the token (a new access generation), so the cookie-only listener leaves first.
  cookieOnly();
  const withToken = subscribePeopleRecents("user:4:2", "token", () => {});
  expect(subscriptions).toBe(before.subscriptions + 1);
  connect();
  withToken();
  expect(closes).toBe(before.closes + 1);
});

test("an update during the initial handshake appears without a follow-up event", async () => {
  const chat = { id: "during-handshake", kind: "group_chat", pinned: false, unread: false };
  let visible: unknown[] = [];
  listing = async () => ({ agents: [], groups: visible, direct: [] });
  const before = calls;
  const release = subscribePeopleRecents("user:5", "token", () => {});
  expect(calls).toBe(before);
  visible = [chat];
  connect();
  await settle();
  expect(calls).toBe(before + 1);
  expect(getPeopleRecentsSnapshot().rows.map((row) => row.id)).toEqual(["during-handshake"]);
  release();
});

test("a stream that never answers still loads the snapshot after the bounded wait", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const before = calls;
  const release = subscribePeopleRecents("user:5-silent", "token", () => {});
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(calls).toBe(before);
  await new Promise((resolve) => setTimeout(resolve, 800));
  expect(calls).toBe(before + 1);
  release();
});

test("readiness after the bounded wait reads the list again, so a gap update shows", async () => {
  const chat = { id: "after-slow-handshake", kind: "group_chat", pinned: false, unread: false };
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const before = calls;
  const release = subscribePeopleRecents("user:5-slow", "token", () => {});
  await new Promise((resolve) => setTimeout(resolve, 3300));
  expect(calls).toBe(before + 1);
  listing = async () => ({ agents: [], groups: [chat], direct: [] });
  connect();
  await settle();
  expect(calls).toBe(before + 2);
  expect(getPeopleRecentsSnapshot().rows.map((row) => row.id)).toEqual(["after-slow-handshake"]);
  release();
});

test("a list already loaded before readiness gets no second request from the bounded wait", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const before = calls;
  const release = subscribePeopleRecents("user:5-early", "token", () => {});
  window.dispatchEvent(new Event("studio:chat-notifications-changed"));
  await new Promise((resolve) => setTimeout(resolve, 3300));
  expect(calls).toBe(before + 1);
  release();
});

test("a failed first stream attempt still loads a usable snapshot", async () => {
  const chat = { id: "after-failed-handshake", kind: "group_chat", pinned: false, unread: false };
  listing = async () => ({ agents: [], groups: [chat], direct: [] });
  const before = calls;
  const release = subscribePeopleRecents("user:5-failed", "token", () => {});
  notify({ type: "disconnected", payload: {} });
  await settle();
  expect(calls).toBe(before + 1);
  expect(getPeopleRecentsSnapshot().rows.map((row) => row.id)).toEqual(["after-failed-handshake"]);
  release();
});

test("a first connect adds no second list request; a real reconnect refreshes it", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const before = calls;
  const release = subscribePeopleRecents("user:5", "token", () => {});
  connect();
  await settle();
  expect(calls).toBe(before + 1);
  notify({ type: "reconnected", payload: {} });
  await settle();
  expect(calls).toBe(before + 2);
  release();
});

const until = async (done: () => boolean, ms = 4000) => {
  for (let waited = 0; !done() && waited < ms; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
};

test("a burst of badge hints makes one list request, not one per hint", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const release = subscribePeopleRecents("user:6", "token", () => {});
  connect();
  await settle();
  const before = calls;
  for (let i = 0; i < 6; i++) {
    notify({ type: "badges_stale", payload: {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(calls).toBe(before);
  await until(() => calls > before);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(calls).toBe(before + 1);
  release();
});

test("a steady trickle of badge hints still refreshes once per window", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const release = subscribePeopleRecents("user:7", "token", () => {});
  connect();
  await settle();
  const before = calls;
  const trickle = setInterval(() => notify({ type: "badges_stale", payload: {} }), 400);
  await until(() => calls > before, 3500);
  clearInterval(trickle);
  expect(calls).toBe(before + 1);
  release();
});

test("an activity hint covers a badge hint waiting for its window", async () => {
  listing = async () => ({ agents: [], groups: [], direct: [] });
  const release = subscribePeopleRecents("user:8", "token", () => {});
  connect();
  await settle();
  const before = calls;
  notify({ type: "badges_stale", payload: {} });
  notify({ type: "chat_activity", payload: {} });
  await settle();
  expect(calls).toBe(before + 1);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(calls).toBe(before + 1);
  release();
});
