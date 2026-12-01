import { describe, expect, test } from "bun:test";
import { locatePassages, type MarkdownCommentPaintInput, markdownCommentPaint } from "../markdown-comment-paint";

const base: MarkdownCommentPaintInput = {
  threads: [
    { id: "a", status: "open" },
    { id: "b", status: "open" },
  ],
  located: new Set(["a", "b"]),
  filter: "open",
  interactive: true,
  selectedId: null,
  focusedId: null,
  hasLocatedDraft: false,
};

describe("markdownCommentPaint", () => {
  test("comment mode paints every open thread and the one being looked at", () => {
    expect(markdownCommentPaint({ ...base, selectedId: "a", focusedId: "a" })).toEqual({
      listed: ["a", "b"],
      pinIds: ["a", "b"],
      passageIds: ["a", "b"],
      activeIds: ["a"],
      paintDraft: false,
    });
  });

  test("a thread marked as done stops painting in the open list, though it is still focused", () => {
    const resolved = markdownCommentPaint({
      ...base,
      threads: [
        { id: "a", status: "resolved" },
        { id: "b", status: "open" },
      ],
      selectedId: "a",
      focusedId: "a",
    });
    expect(resolved).toMatchObject({ pinIds: ["b"], passageIds: ["b"], activeIds: [] });
    // In the resolved list it paints again, and the open one does not.
    expect(
      markdownCommentPaint({ ...base, threads: [{ id: "a", status: "resolved" }], filter: "resolved", focusedId: "a" }),
    ).toMatchObject({ pinIds: ["a"], activeIds: ["a"] });
  });

  test("a cancelled or unlocated draft stops painting, and a draft never paints with comment mode off", () => {
    expect(markdownCommentPaint({ ...base, hasLocatedDraft: true }).paintDraft).toBe(true);
    expect(markdownCommentPaint({ ...base, hasLocatedDraft: false }).paintDraft).toBe(false);
    expect(markdownCommentPaint({ ...base, interactive: false, hasLocatedDraft: true }).paintDraft).toBe(false);
  });

  test("comment mode off paints nothing, even a focused or selected thread", () => {
    expect(markdownCommentPaint({ ...base, interactive: false, selectedId: "b", focusedId: "a" })).toEqual({
      listed: ["a", "b"],
      pinIds: [],
      passageIds: [],
      activeIds: [],
      paintDraft: false,
    });
  });

  test("a detached thread paints nothing", () => {
    expect(markdownCommentPaint({ ...base, located: new Set(["b"]), focusedId: "a" })).toMatchObject({
      pinIds: ["b"],
      activeIds: [],
    });
  });
});

describe("locatePassages", () => {
  const thread = { id: "a", anchorQuote: "Ship on Friday", anchorPrefix: "Plan\n", anchorSuffix: " unless" };

  test("finds each passage, and detaches one the text no longer holds", () => {
    const { located, detached } = locatePassages("Plan\nShip on Friday unless QA.", [
      thread,
      { id: "b", anchorQuote: "Launch on Monday", anchorPrefix: "", anchorSuffix: "" },
    ]);
    expect(located.get("a")).toEqual({ start: 5, end: 19 });
    expect(detached).toEqual(["b"]);
  });

  test("an emptied document detaches every passage", () => {
    expect(locatePassages("", [thread])).toEqual({ located: new Map(), detached: ["a"] });
  });
});
