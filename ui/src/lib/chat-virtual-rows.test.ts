import { describe, expect, it } from "bun:test";
import type { VirtualItem } from "@tanstack/react-virtual";
import type { TaskConversationItem } from "../api/task-conversation";
import {
  appendedTailRows,
  CHAT_PINNED_TAIL_ROWS,
  CHAT_REMEMBERED_ROW_SIZE_TASKS,
  CHAT_TAIL_ANNOUNCEMENT_CHARS,
  conversationRowIndexes,
  estimateConversationRowSize,
  recallConversationRowSizes,
  rememberConversationRowSizes,
  rowIndexOfKey,
  rowResizeMovesView,
  tailAnnouncement,
} from "./chat-virtual-rows";

function message(text: string, role: "user" | "assistant" = "assistant"): TaskConversationItem {
  return { type: "message", role, text } as TaskConversationItem;
}

function sizes(...keys: string[]): VirtualItem[] {
  return keys.map((key, index) => ({ key, index, start: index * 100, end: index * 100 + 90, size: 90, lane: 0 }));
}

describe("estimateConversationRowSize", () => {
  it("grows a reply with its text and adds the day divider above it", () => {
    const short = estimateConversationRowSize(message("Done."), false);
    const long = estimateConversationRowSize(message("word ".repeat(400)), false);
    expect(long).toBeGreaterThan(short);
    expect(estimateConversationRowSize(message("Done."), true)).toBeGreaterThan(short);
  });

  it("caps a huge reply's guess instead of reserving its whole length", () => {
    const huge = estimateConversationRowSize(message("x".repeat(5_000_000)), false);
    expect(huge).toBeLessThan(4_000);
  });

  it("keeps a collapsed tool group small", () => {
    const group = { type: "tool_group", previews: [] } as unknown as TaskConversationItem;
    expect(estimateConversationRowSize(group, false)).toBeLessThan(50);
  });
});

describe("conversationRowIndexes", () => {
  it("mounts the view with overscan plus the newest rows, in order", () => {
    const indexes = conversationRowIndexes({ startIndex: 10, endIndex: 12, overscan: 2, count: 100 }, null);
    expect(indexes).toEqual([8, 9, 10, 11, 12, 13, 14, 97, 98, 99]);
    expect(indexes.slice(-CHAT_PINNED_TAIL_ROWS)).toEqual([97, 98, 99]);
  });

  it("keeps the focused row mounted far from the view", () => {
    expect(conversationRowIndexes({ startIndex: 50, endIndex: 50, overscan: 0, count: 100 }, 3)).toEqual([
      3, 50, 97, 98, 99,
    ]);
  });

  it("ignores a pinned row that no longer exists and never repeats a row", () => {
    expect(conversationRowIndexes({ startIndex: 0, endIndex: 2, overscan: 1, count: 4 }, 9)).toEqual([0, 1, 2, 3]);
  });
});

describe("remembered row sizes", () => {
  it("returns a chat's last measured heights and forgets the oldest chats past the limit", () => {
    for (let index = 0; index <= CHAT_REMEMBERED_ROW_SIZE_TASKS; index += 1) {
      rememberConversationRowSizes(`task-${index}`, sizes(`row-${index}`));
    }
    expect(recallConversationRowSizes("task-0")).toEqual([]);
    expect(recallConversationRowSizes(`task-${CHAT_REMEMBERED_ROW_SIZE_TASKS}`).map((item) => item.key)).toEqual([
      `row-${CHAT_REMEMBERED_ROW_SIZE_TASKS}`,
    ]);
  });

  it("refreshes a chat's place in the order when it is remembered again", () => {
    rememberConversationRowSizes("kept", sizes("a"));
    for (let index = 0; index < CHAT_REMEMBERED_ROW_SIZE_TASKS - 1; index += 1) {
      rememberConversationRowSizes(`other-${index}`, sizes("b"));
    }
    rememberConversationRowSizes("kept", sizes("a", "c"));
    rememberConversationRowSizes("newest", sizes("d"));
    expect(recallConversationRowSizes("kept").map((item) => item.key)).toEqual(["a", "c"]);
  });
});

describe("rowResizeMovesView", () => {
  const reading = { followsTail: false };

  it("moves the view for a first measurement of a row starting above the view top", () => {
    expect(rowResizeMovesView({ ...reading, start: 900, end: 1100, firstMeasure: true, viewTop: 1000 })).toBe(true);
    expect(rowResizeMovesView({ ...reading, start: 1000, end: 1200, firstMeasure: true, viewTop: 1000 })).toBe(false);
  });

  it("moves the view for a re-measurement only when the whole row is above the view top", () => {
    expect(rowResizeMovesView({ ...reading, start: 700, end: 1000, firstMeasure: false, viewTop: 1000 })).toBe(true);
    // A reply crossing the top that grows at its bottom must not drag the reader's line.
    expect(rowResizeMovesView({ ...reading, start: 900, end: 1100, firstMeasure: false, viewTop: 1000 })).toBe(false);
  });

  it("leaves the view to tail-follow while the chat follows its latest message", () => {
    const following = { followsTail: true, viewTop: 1000 };
    expect(rowResizeMovesView({ ...following, start: 900, end: 1100, firstMeasure: true })).toBe(false);
    expect(rowResizeMovesView({ ...following, start: 700, end: 1000, firstMeasure: false })).toBe(false);
  });
});

describe("appendedTailRows", () => {
  const ids = (...names: string[]) => names.map((id) => ({ id }));
  it("returns the rows after the reader's last row", () => {
    expect(appendedTailRows("b", ids("a", "b", "c", "d"))).toEqual(ids("c", "d"));
  });
  it("returns nothing for an earlier page above, a first render, or a lost last row", () => {
    expect(appendedTailRows("b", ids("x", "y", "a", "b"))).toEqual([]);
    expect(appendedTailRows(null, ids("a", "b"))).toEqual([]);
    expect(appendedTailRows("gone", ids("a", "b"))).toEqual([]);
  });
});

describe("tailAnnouncement", () => {
  const message = (role: "user" | "assistant", text: string) =>
    ({ id: text, type: "message", role, text }) as unknown as TaskConversationItem;
  it("speaks only replies, capped", () => {
    expect(tailAnnouncement([message("user", "hi"), message("assistant", " Done. ")])).toBe("Done.");
    const long = tailAnnouncement([message("assistant", "x".repeat(CHAT_TAIL_ANNOUNCEMENT_CHARS + 50))]);
    expect(long).toHaveLength(CHAT_TAIL_ANNOUNCEMENT_CHARS + 1);
  });
});

describe("rowIndexOfKey", () => {
  const rows = [
    { id: "a", type: "message" },
    { id: "g-old", type: "tool_group" },
    { id: "m", type: "message" },
  ] as TaskConversationItem[];

  it("finds a row by its own id", () => {
    expect(rowIndexOfKey(rows, "m")).toBe(2);
  });

  it("finds a merged row by the id of any group it sums, so a changed leading id keeps the reader's place", () => {
    const aliases = new Map([["g-old", ["g-old", "g-previous-first"]]]);
    expect(rowIndexOfKey(rows, "g-previous-first", aliases)).toBe(1);
    expect(rowIndexOfKey(rows, "g-previous-first")).toBe(-1);
  });

  it("finds nothing for no key", () => {
    expect(rowIndexOfKey(rows, undefined)).toBe(-1);
  });
});
