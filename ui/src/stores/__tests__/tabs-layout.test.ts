import { describe, expect, test } from "bun:test";
import {
  dropEdgeAt,
  dropPreviewRect,
  insertPane,
  type LayoutNode,
  movePaneInLayout,
  type PaneNode,
  paneAt,
  paneRects,
  panesOf,
  parseLayout,
  pruneLayout,
  removePane,
  settleParked,
  shownPanes,
  splitRects,
} from "../tabs-layout";

const pane = (id: string, tabId = id): PaneNode => ({ type: "pane", id, tabId });

/** a | (b over c) */
function threePanes(): LayoutNode {
  const row = insertPane(pane("a"), "a", "right", pane("b"), "s1");
  return insertPane(row, "b", "bottom", pane("c"), "s2");
}

describe("pane layout", () => {
  test("lays panes out as fractions of the window", () => {
    const rects = paneRects(threePanes());
    expect(rects.get("a")).toEqual({ x: 0, y: 0, width: 0.5, height: 1 });
    expect(rects.get("b")).toEqual({ x: 0.5, y: 0, width: 0.5, height: 0.5 });
    expect(rects.get("c")).toEqual({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
  });

  test("lists panes in reading order and finds every split's seam box", () => {
    const layout = threePanes();
    expect(panesOf(layout).map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(splitRects(layout).map(({ split, rect }) => [split.id, rect])).toEqual([
      ["s1", { x: 0, y: 0, width: 1, height: 1 }],
      ["s2", { x: 0.5, y: 0, width: 0.5, height: 1 }],
    ]);
  });

  test("a removed pane gives its space to its sibling", () => {
    const layout = removePane(threePanes(), "b");
    expect(paneRects(layout).get("c")).toEqual({ x: 0.5, y: 0, width: 0.5, height: 1 });
    expect(removePane(pane("a"), "a")).toBeNull();
  });

  test("prunes panes whose tab is gone or shown twice", () => {
    const layout = insertPane(threePanes(), "c", "right", pane("d", "a"), "s3");
    const pruned = pruneLayout(layout, new Set(["a", "c"]));
    expect(panesOf(pruned).map((item) => item.tabId)).toEqual(["a", "c"]);
  });

  test("picks the edge the pointer leans toward, and the centre in the middle third", () => {
    const rect = { x: 0, y: 0, width: 300, height: 300 };
    expect(dropEdgeAt(rect, { x: 10, y: 150 })).toBe("left");
    expect(dropEdgeAt(rect, { x: 290, y: 150 })).toBe("right");
    expect(dropEdgeAt(rect, { x: 150, y: 10 })).toBe("top");
    expect(dropEdgeAt(rect, { x: 150, y: 295 })).toBe("bottom");
    expect(dropEdgeAt(rect, { x: 150, y: 150 })).toBe("center");
    // Near a corner the nearer edge wins.
    expect(dropEdgeAt(rect, { x: 20, y: 5 })).toBe("top");
    expect(dropEdgeAt({ x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0 })).toBe("center");
  });

  test("previews the half a drop would take", () => {
    const rect = { x: 0.5, y: 0, width: 0.5, height: 1 };
    expect(dropPreviewRect(rect, "right")).toEqual({ x: 0.75, y: 0, width: 0.25, height: 1 });
    expect(dropPreviewRect(rect, "top")).toEqual({ x: 0.5, y: 0, width: 0.5, height: 0.5 });
    expect(dropPreviewRect(rect, "center")).toBe(rect);
  });

  test("reads back only well-formed saved layouts", () => {
    expect(parseLayout(threePanes())).toEqual(threePanes());
    expect(parseLayout({ type: "split", id: "s", direction: "diagonal", a: pane("a"), b: pane("b") })).toBeNull();
    expect(
      parseLayout({ type: "split", id: "s", direction: "row", ratio: 9, a: pane("a"), b: { type: "pane" } }),
    ).toEqual(pane("a"));
    expect(
      parseLayout({ type: "split", id: "s", direction: "row", ratio: 9, a: pane("a"), b: pane("b") }),
    ).toMatchObject({
      ratio: 0.85,
    });
    expect(parseLayout("nonsense")).toBeNull();
  });

  test("moving a pane onto another pane's edge takes it out of its place and splits there", () => {
    // a | (b over c) → move a under c: b over (c over a)
    const moved = movePaneInLayout(threePanes(), "a", "c", "bottom", "s9");
    expect(panesOf(moved).map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(moved).toMatchObject({ type: "split", id: "s2", direction: "column", b: { id: "s9", direction: "column" } });
    // The moved pane keeps its id and tab, so its page keeps its tree.
    expect(panesOf(moved).find((item) => item.id === "a")).toEqual(pane("a"));
  });

  test("moving a pane onto another pane's centre swaps the two panes' tabs", () => {
    const layout = threePanes();
    const swapped = movePaneInLayout(layout, "a", "c", "center", "s9");
    expect(panesOf(swapped).map((item) => [item.id, item.tabId])).toEqual([
      ["a", "c"],
      ["b", "b"],
      ["c", "a"],
    ]);
    expect(paneRects(swapped)).toEqual(paneRects(layout));
  });

  test("a move that would leave the layout as it was changes nothing", () => {
    const layout = threePanes();
    expect(movePaneInLayout(layout, "a", "a", "right", "s9")).toBe(layout);
    expect(movePaneInLayout(layout, "a", "a", "center", "s9")).toBe(layout);
    expect(movePaneInLayout(layout, "missing", "a", "left", "s9")).toBe(layout);
    expect(movePaneInLayout(layout, "a", "missing", "left", "s9")).toBe(layout);
    // a | b dropped back on b's left edge is still a | b; its ratio survives.
    const row = { ...(insertPane(pane("a"), "a", "right", pane("b"), "s1") as LayoutNode), ratio: 0.3 } as LayoutNode;
    expect(movePaneInLayout(row, "a", "b", "left", "s9")).toBe(row);
    expect(panesOf(movePaneInLayout(row, "a", "b", "right", "s9")).map((item) => item.id)).toEqual(["b", "a"]);
  });

  test("finds the pane under a point", () => {
    const panes = [
      { id: "left", rect: { x: 0, y: 0, width: 10, height: 10 } },
      { id: "right", rect: { x: 10, y: 0, width: 10, height: 10 } },
    ];
    expect(paneAt({ x: 15, y: 5 }, panes)?.id).toBe("right");
    expect(paneAt({ x: 25, y: 5 }, panes)).toBeNull();
  });
});

describe("shownPanes", () => {
  test("a wide screen draws every pane of the split", () => {
    expect(shownPanes(threePanes(), "b", false).map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  test("a narrow screen draws the focused pane alone and leaves the layout whole", () => {
    const layout = threePanes();
    expect(shownPanes(layout, "c", true).map((item) => item.id)).toEqual(["c"]);
    expect(panesOf(layout)).toHaveLength(3);
  });

  test("a stale focus falls back to the first pane instead of drawing nothing", () => {
    expect(shownPanes(threePanes(), "gone", true).map((item) => item.id)).toEqual(["a"]);
    expect(shownPanes(threePanes(), null, true).map((item) => item.id)).toEqual(["a"]);
  });

  test("a single pane and an empty window are unchanged", () => {
    expect(shownPanes(pane("a"), null, true)).toEqual([pane("a")]);
    expect(shownPanes(null, null, true)).toEqual([]);
  });
});

describe("settleParked", () => {
  const split = (a: string, b: string): LayoutNode => ({
    type: "split",
    id: `s-${a}`,
    direction: "row",
    ratio: 0.5,
    a: { type: "pane", id: `p-${a}`, tabId: a },
    b: { type: "pane", id: `p-${b}`, tabId: b },
  });

  test("drops tabs that are gone or on screen, and a split left with one pane", () => {
    const parked = [split("a", "va"), split("b", "vb")];
    const onScreen: LayoutNode = { type: "pane", id: "p-b", tabId: "b" };
    const settled = settleParked(parked, onScreen, new Set(["a", "va", "b", "vb"]));
    expect(settled).toHaveLength(1);
    expect(panesOf(settled[0] ?? null).map((pane) => pane.tabId)).toEqual(["a", "va"]);
    // A view that is gone leaves a lone pane, which is no split.
    expect(settleParked([split("a", "va")], null, new Set(["a"]))).toEqual([]);
  });

  test("a tab lives in one parked split only", () => {
    const settled = settleParked([split("a", "v"), split("c", "v")], null, new Set(["a", "c", "v"]));
    expect(settled).toHaveLength(1);
  });
});
