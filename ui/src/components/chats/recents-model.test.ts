import { describe, expect, test } from "bun:test";
import type { Row } from "../../api/chat-v1-types";
import { foldThreadsIntoGroups, mergeRecents, peopleChatsListed } from "./recents-model";

const row = (id: string, at: string): Row => ({
  id,
  kind: "group_chat",
  title: id,
  project: null,
  parent: null,
  state: null,
  unread: true,
  unreadCount: 1,
  lastActivityAt: at,
  preview: { authorName: "", text: "" },
  task: null,
  muted: false,
});
test("inserts people chats chronologically while preserving legacy page order and matching rows", () => {
  const old = [
    { id: "legacy", createdAt: "2026-01-01" },
    { id: "same", createdAt: "2026-01-02" },
  ];
  const merged = mergeRecents(old, [row("group", "2026-01-04"), row("same", "2026-01-03")]);
  expect(merged.map((e) => e.id)).toEqual(["group", "legacy", "same"]);
  expect(merged[2]?.item).toBe(old[1]);
});
test("missing wire rows respect title and unread filters without removing legacy rows", () => {
  const muted = { ...row("muted", "2026-01-03"), muted: true };
  expect(
    mergeRecents([{ id: "legacy", createdAt: "2026-01-01" }], [muted, row("Match", "2026-01-02")], "match", true).map(
      (e) => e.id,
    ),
  ).toEqual(["Match", "legacy"]);
});

test("extra agent rows never replace legacy action rows or pagination", () => {
  expect(mergeRecents([], [{ ...row("agent", "2026-01-10"), kind: "agent" }])).toEqual([]);
});

test("people:false keeps only the agent chats, with their wire rows still attached", () => {
  const items = [{ id: "same", createdAt: "2026-01-02" }];
  const merged = mergeRecents(items, [row("group", "2026-01-04"), row("same", "2026-01-03")], "", false, false);
  expect(merged.map((e) => e.id)).toEqual(["same"]);
  expect(merged[0]?.row?.id).toBe("same");
});

test('people:"with-agent" adds only the groups an agent works in', () => {
  const items = [{ id: "task", createdAt: "2026-01-02" }];
  const plain = row("plain", "2026-01-05");
  const withAgent = { ...row("with-agent", "2026-01-04"), agents: ["claude"] };
  const dm = { ...row("dm", "2026-01-06"), kind: "dm" as const, agents: undefined };
  const merged = mergeRecents(items, [plain, withAgent, dm], "", false, "with-agent");
  expect(merged.map((e) => e.id)).toEqual(["with-agent", "task"]);
});

describe("foldThreadsIntoGroups", () => {
  const thread = (id: string, parent: string, at: string, extra: Partial<Row> = {}): Row => ({
    ...row(id, at),
    kind: "thread",
    unread: false,
    unreadCount: 0,
    parent: { id: parent, title: parent },
    preview: { authorName: "claude", text: "Here are three options" },
    ...extra,
  });
  const group = (extra: Partial<Row> = {}): Row => ({
    ...row("g", "2026-01-01T00:00:00Z"),
    unread: false,
    unreadCount: 0,
    ...extra,
  });

  test("a followed thread's unread messages and newer activity move onto its group; the thread row drops out", () => {
    const folded = foldThreadsIntoGroups([
      group(),
      thread("t1", "g", "2026-01-02T00:00:00Z", { unread: true, unreadCount: 2 }),
    ]);
    expect(folded.map((r) => r.id)).toEqual(["g"]);
    expect(folded[0]).toMatchObject({
      unread: true,
      unreadCount: 2,
      lastActivityAt: "2026-01-02T00:00:00Z",
      unreadThreadId: "t1",
    });
    expect(folded[0]?.preview.text).toBe("Here are three options");
  });

  test("the group opens on the newest unread thread and counts every unread one", () => {
    const [folded] = foldThreadsIntoGroups([
      group({ unread: true, unreadCount: 1 }),
      thread("old", "g", "2026-01-02T00:00:00Z", { unread: true, unreadCount: 1 }),
      thread("new", "g", "2026-01-03T00:00:00Z", { unread: true, unreadCount: 3 }),
    ]);
    expect(folded?.unreadThreadId).toBe("new");
    expect(folded?.unreadCount).toBe(5);
    // Reading the group must read each folded thread at its own time, and the group at its own.
    expect(folded?.folded).toEqual({
      ownLastActivityAt: "2026-01-01T00:00:00Z",
      unreadThreads: [
        { id: "new", lastActivityAt: "2026-01-03T00:00:00Z" },
        { id: "old", lastActivityAt: "2026-01-02T00:00:00Z" },
      ],
    });
  });

  test("a muted group or muted thread adds nothing; a group without threads is untouched", () => {
    const quiet = group({ muted: true });
    expect(
      foldThreadsIntoGroups([quiet, thread("t", "g", "2026-01-02T00:00:00Z", { unread: true, unreadCount: 4 })])[0],
    ).toMatchObject({
      unread: false,
      unreadCount: 0,
    });
    expect(
      foldThreadsIntoGroups([
        group(),
        thread("t", "g", "2026-01-02T00:00:00Z", { unread: true, muted: true, unreadCount: 4 }),
      ])[0]?.unreadThreadId,
    ).toBeUndefined();
    const plain = group();
    expect(foldThreadsIntoGroups([plain])[0]).toBe(plain);
  });

  test("a newer, already-read thread still leaves the group's own activity known for its receipt", () => {
    const [folded] = foldThreadsIntoGroups([
      group({ unread: true, unreadCount: 1 }),
      thread("t", "g", "2026-01-05T00:00:00Z"),
    ]);
    expect(folded?.lastActivityAt).toBe("2026-01-05T00:00:00Z");
    expect(folded?.folded).toEqual({ ownLastActivityAt: "2026-01-01T00:00:00Z", unreadThreads: [] });
  });

  test("a thread whose group is not in the list is dropped", () => {
    expect(foldThreadsIntoGroups([thread("t", "elsewhere", "2026-01-02T00:00:00Z")])).toEqual([]);
  });
});

describe("peopleChatsListed", () => {
  const none = new Set<string>();
  const options = { show: true, search: "", unreadOnly: false, hiddenIds: none };
  test("lists people chats only where the page shows them", () => {
    expect(peopleChatsListed([row("g1", "2026-01-01")], options)).toBe(true);
    expect(peopleChatsListed([row("g1", "2026-01-01")], { ...options, show: false })).toBe(false);
  });
  test("an unread DM the Needs you block does not draw stays listed", () => {
    const dm = { ...row("dm1", "2026-01-01"), kind: "dm" as const };
    expect(peopleChatsListed([dm], { ...options, hiddenIds: new Set(["agent-task"]) })).toBe(true);
    expect(peopleChatsListed([dm], { ...options, hiddenIds: new Set(["dm1"]) })).toBe(false);
  });
  test("search and unread-only narrow it, and agent rows never count", () => {
    expect(peopleChatsListed([row("design", "2026-01-01")], { ...options, search: "xyz" })).toBe(false);
    expect(peopleChatsListed([row("design", "2026-01-01")], { ...options, search: "des" })).toBe(true);
    const read = { ...row("g2", "2026-01-01"), unread: false };
    expect(peopleChatsListed([read], { ...options, unreadOnly: true })).toBe(false);
    const agent = { ...row("a1", "2026-01-01"), kind: "agent" as const };
    expect(peopleChatsListed([agent], options)).toBe(false);
  });
});
