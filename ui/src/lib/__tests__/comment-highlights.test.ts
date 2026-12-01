import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { clearCommentHighlights, setCommentHighlights } from "../comment-highlights";

// The names index.css styles with `::highlight(...)`.
const COMMENT_HIGHLIGHT = "studio-comment";
const ACTIVE_COMMENT_HIGHLIGHT = "studio-comment-active";

class FakeHighlight {
  readonly ranges: unknown[];
  constructor(...ranges: unknown[]) {
    this.ranges = ranges;
  }
}

const painted = new Map<string, FakeHighlight>();
const globals = globalThis as unknown as Record<string, unknown>;
const original = { Highlight: globals.Highlight, CSS: globals.CSS };

beforeAll(() => {
  globals.Highlight = FakeHighlight;
  globals.CSS = { highlights: painted };
});

afterEach(() => {
  clearCommentHighlights("split");
  clearCommentHighlights("fullscreen");
});

// A single-process lane shares globalThis with every later file.
afterAll(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

describe("comment highlights", () => {
  test("paints the passages of every mounted document and drops an owner's when it leaves", () => {
    const [a, b, c] = [{ id: "a" }, { id: "b" }, { id: "c" }] as unknown as AbstractRange[];
    setCommentHighlights("split", { passages: [a as AbstractRange], active: [] });
    setCommentHighlights("fullscreen", { passages: [b as AbstractRange], active: [c as AbstractRange] });
    expect(painted.get(COMMENT_HIGHLIGHT)?.ranges).toEqual([a, b]);
    expect(painted.get(ACTIVE_COMMENT_HIGHLIGHT)?.ranges).toEqual([c]);

    clearCommentHighlights("fullscreen");
    expect(painted.get(COMMENT_HIGHLIGHT)?.ranges).toEqual([a]);
    expect(painted.has(ACTIVE_COMMENT_HIGHLIGHT)).toBe(false);

    clearCommentHighlights("split");
    expect(painted.size).toBe(0);
  });
});
