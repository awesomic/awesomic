import { describe, expect, test } from "bun:test";
import type { Row } from "@/api/chat-v1-types";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { installStoragePolyfills } from "@/test-utils/storage-polyfill";
import {
  buildMessageSections,
  MESSAGES_RECENTS_LIMIT,
  persistCollapsed,
  readCollapsed,
  sectionUnreadMessages,
  unreadFirst,
  visibleSectionRows,
} from "./messages-sections";

const row = (id: string, kind: Row["kind"], at: string, extra: Partial<Row> = {}): Row => ({
  id,
  kind,
  title: id,
  project: null,
  parent: null,
  state: null,
  unread: false,
  unreadCount: 0,
  lastActivityAt: at,
  preview: { authorName: "", text: "" },
  task: null,
  muted: false,
  ...extra,
});

describe("buildMessageSections", () => {
  const rows = [
    row("a1", "agent", "2026-01-05T00:00:00Z", { provider: "claude" }),
    row("g-old", "group_chat", "2026-01-01T00:00:00Z", { title: "Design system" }),
    row("g-new", "group_chat", "2026-01-03T00:00:00Z", { title: "Launch week", unread: true }),
    row("g-agent", "group_chat", "2026-01-06T00:00:00Z", { title: "Brand sprint", agents: ["claude"] }),
    row("d1", "dm", "2026-01-02T00:00:00Z", { title: "", peer: { id: "u", name: "Daria Designer", avatarUrl: null } }),
    row("t1", "thread", "2026-01-04T00:00:00Z", {
      title: "Try headlines",
      parent: { id: "g-new", title: "Launch week" },
      unread: true,
    }),
  ];
  test("sections are newest first; direct messages hold people only", () => {
    const s = buildMessageSections(rows);
    expect(s.groups.map((r) => r.id)).toEqual(["g-agent", "g-new", "g-old"]);
    expect(s.direct.map((r) => r.id)).toEqual(["d1"]);
  });
  test("Agents holds chats with an agent and groups an agent was called into; the group stays in Groups too", () => {
    const s = buildMessageSections(rows);
    expect(s.agents.map((r) => r.id)).toEqual(["g-agent", "a1"]);
    expect(s.groups.some((r) => r.id === "g-agent")).toBe(true);
  });
  test("a task no agent ran on is not a chat", () => {
    const s = buildMessageSections([...rows, row("human", "agent", "2026-01-07T00:00:00Z")]);
    expect(s.all.some((r) => r.id === "human")).toBe(false);
  });
  test("threads are hidden everywhere", () => {
    const s = buildMessageSections(rows);
    expect([...s.recents, ...s.direct, ...s.agents, ...s.groups].some((r) => r.kind === "thread")).toBe(false);
  });
  test("Recents is the newest few of every kind, a pinned chat included", () => {
    const pinned = rows.map((r) => (r.id === "g-agent" ? { ...r, pinned: true } : r));
    const s = buildMessageSections(pinned);
    expect(s.recents.map((r) => r.id)).toEqual(["g-agent", "a1", "g-new", "d1", "g-old"]);
    const many = Array.from({ length: 9 }, (_, i) => row(`m${i}`, "dm", `2026-02-0${i + 1}T00:00:00Z`));
    expect(buildMessageSections(many).recents).toHaveLength(MESSAGES_RECENTS_LIMIT);
  });
  test("search finds a DM by the person and narrows every section", () => {
    expect(buildMessageSections(rows, { query: "daria" }).direct).toHaveLength(1);
    expect(buildMessageSections(rows, { query: "launch" }).groups).toHaveLength(1);
    expect(buildMessageSections(rows, { query: "nothing" })).toEqual({
      all: [],
      recents: [],
      direct: [],
      agents: [],
      groups: [],
    });
  });
  test("ties break by id so the order is stable", () => {
    const s = buildMessageSections([row("b", "dm", "x"), row("a", "dm", "x")]);
    expect(s.direct.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("visibleSectionRows", () => {
  const many = Array.from({ length: 12 }, (_, i) =>
    row(`r${i}`, "group_chat", `2026-01-${String(30 - i).padStart(2, "0")}`),
  );
  test("collapsed keeps the newest few and reports the rest", () => {
    const v = visibleSectionRows(many, { limit: 5 });
    expect(v.rows).toHaveLength(5);
    expect(v.hidden).toBe(7);
  });
  test("an unread row and the open chat are never hidden", () => {
    const withUnread = many.map((r, i) => (i === 10 ? { ...r, unread: true } : r));
    const v = visibleSectionRows(withUnread, { limit: 5, activeId: "r8" });
    expect(v.rows.map((r) => r.id)).toEqual(["r0", "r1", "r2", "r3", "r4", "r8", "r10"]);
    expect(v.hidden).toBe(5);
  });
  test("a muted unread row may hide", () => {
    const muted = many.map((r, i) => (i === 10 ? { ...r, unread: true, muted: true } : r));
    expect(visibleSectionRows(muted, { limit: 5 }).rows).toHaveLength(5);
  });
  test("expanded shows everything", () => {
    expect(visibleSectionRows(many, { limit: 5, expanded: true })).toEqual({ rows: many, hidden: 0 });
  });
});

test("sectionUnreadMessages sums the new messages of unmuted chats only", () => {
  expect(
    sectionUnreadMessages([
      row("a", "dm", "x", { unread: true, unreadCount: 3 }),
      row("b", "dm", "x", { unread: true, unreadCount: 120 }),
      row("c", "dm", "x", { unread: true, unreadCount: 9, muted: true }),
      row("d", "dm", "x"),
    ]),
  ).toBe(123);
});

describe("unreadFirst", () => {
  const list = [
    row("a", "dm", "2026-01-04T00:00:00Z"),
    row("b", "group_chat", "2026-01-03T00:00:00Z", { unread: true }),
    row("c", "group_chat", "2026-01-02T00:00:00Z", { unread: true, muted: true }),
    row("d", "dm", "2026-01-01T00:00:00Z", { unread: true }),
  ];
  test("unread chats lead, the rest keep their order, a muted unread chat does not lead", () => {
    expect(unreadFirst(list).map((r) => r.id)).toEqual(["b", "d", "a", "c"]);
  });
  test("a list with nothing unread is unchanged", () => {
    const calm = list.map((r) => ({ ...r, unread: false }));
    expect(unreadFirst(calm).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("Chats panel folds", () => {
  const key = (id: string) => `${STORAGE_KEYS.messagesSectionCollapsed}.${id}`;

  test("with nothing stored, Recents is open and Agents, Direct messages and Groups are folded", () => {
    installStoragePolyfills();
    expect(readCollapsed("recents")).toBe(false);
    expect(readCollapsed("agents")).toBe(true);
    expect(readCollapsed("direct")).toBe(true);
    expect(readCollapsed("groups")).toBe(true);
  });

  test("a fold the reader chose is kept either way", () => {
    installStoragePolyfills();
    persistCollapsed("recents", true);
    persistCollapsed("agents", false);
    expect(localStorage.getItem(key("recents"))).toBe("true");
    expect(readCollapsed("recents")).toBe(true);
    expect(readCollapsed("agents")).toBe(false);
  });
});
