/**
 * The window's pane layout: a binary tree whose leaves are panes, each showing
 * one tab. Pure functions only — the tabs store owns the state and calls these.
 *
 * A pane keeps its id for as long as it lives, so the page it renders keeps its
 * React tree when the window splits, merges or the focus moves.
 */

export type SplitDirection = "row" | "column";
export type PaneNode = { type: "pane"; id: string; tabId: string };
export type SplitNode = {
  type: "split";
  id: string;
  direction: SplitDirection;
  ratio: number;
  a: LayoutNode;
  b: LayoutNode;
};
export type LayoutNode = PaneNode | SplitNode;

/** Where a dragged tab lands on a pane: one of its four halves, or the whole pane. */
export type DropEdge = "left" | "right" | "top" | "bottom" | "center";
export const DROP_EDGES: readonly DropEdge[] = ["left", "right", "top", "bottom", "center"];

/** More panes than this stop being readable on a laptop screen. */
export const MAX_PANES = 4;
/** No pane may be squeezed below this share of its split. */
export const MIN_SPLIT_RATIO = 0.15;

export type Rect = { x: number; y: number; width: number; height: number };

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(1 - MIN_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

export function panesOf(node: LayoutNode | null): PaneNode[] {
  if (!node) return [];
  if (node.type === "pane") return [node];
  return [...panesOf(node.a), ...panesOf(node.b)];
}

/**
 * The panes the window draws. A screen too narrow for a split (a phone, an
 * upright iPad) draws only the focused pane — the first one when focus is
 * stale — while the layout itself keeps the split, so turning the iPad
 * sideways again brings both panes back as they were.
 */
export function shownPanes(node: LayoutNode | null, focusedPaneId: string | null, singlePane: boolean): PaneNode[] {
  const panes = panesOf(node);
  if (!singlePane || panes.length < 2) return panes;
  const focused = panes.find((pane) => pane.id === focusedPaneId) ?? panes[0];
  return focused ? [focused] : [];
}

export function findPane(node: LayoutNode | null, paneId: string): PaneNode | null {
  return panesOf(node).find((pane) => pane.id === paneId) ?? null;
}

export function paneOfTab(node: LayoutNode | null, tabId: string): PaneNode | null {
  return panesOf(node).find((pane) => pane.tabId === tabId) ?? null;
}

/** Every pane's box as fractions (0..1) of the window. */
export function paneRects(
  node: LayoutNode | null,
  rect: Rect = { x: 0, y: 0, width: 1, height: 1 },
): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const walk = (current: LayoutNode, box: Rect) => {
    if (current.type === "pane") {
      out.set(current.id, box);
      return;
    }
    const [first, second] = splitRect(box, current.direction, current.ratio);
    walk(current.a, first);
    walk(current.b, second);
  };
  if (node) walk(node, rect);
  return out;
}

export function splitRect(box: Rect, direction: SplitDirection, ratio: number): [Rect, Rect] {
  if (direction === "row") {
    const width = box.width * ratio;
    return [
      { ...box, width },
      { ...box, x: box.x + width, width: box.width - width },
    ];
  }
  const height = box.height * ratio;
  return [
    { ...box, height },
    { ...box, y: box.y + height, height: box.height - height },
  ];
}

/** Each split's own box, so a divider can be drawn on its seam. */
export function splitRects(node: LayoutNode | null, rect: Rect = { x: 0, y: 0, width: 1, height: 1 }) {
  const out: Array<{ split: SplitNode; rect: Rect }> = [];
  const walk = (current: LayoutNode, box: Rect) => {
    if (current.type === "pane") return;
    out.push({ split: current, rect: box });
    const [first, second] = splitRect(box, current.direction, current.ratio);
    walk(current.a, first);
    walk(current.b, second);
  };
  if (node) walk(node, rect);
  return out;
}

/** The layout with one pane gone; its sibling takes the space the split held. */
export function removePane(node: LayoutNode, paneId: string): LayoutNode | null {
  if (node.type === "pane") return node.id === paneId ? null : node;
  const a = removePane(node.a, paneId);
  const b = removePane(node.b, paneId);
  if (!a) return b;
  if (!b) return a;
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

function mapPanes(node: LayoutNode, fn: (pane: PaneNode) => LayoutNode): LayoutNode {
  if (node.type === "pane") return fn(node);
  const a = mapPanes(node.a, fn);
  const b = mapPanes(node.b, fn);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

export function setPaneTab(node: LayoutNode, paneId: string, tabId: string): LayoutNode {
  return mapPanes(node, (pane) => (pane.id === paneId && pane.tabId !== tabId ? { ...pane, tabId } : pane));
}

/** Puts `pane` on `edge` of the pane `targetId`, halving that pane's space. */
export function insertPane(
  node: LayoutNode,
  targetId: string,
  edge: Exclude<DropEdge, "center">,
  pane: PaneNode,
  splitId: string,
): LayoutNode {
  return mapPanes(node, (target) => {
    if (target.id !== targetId) return target;
    const direction: SplitDirection = edge === "left" || edge === "right" ? "row" : "column";
    const first = edge === "left" || edge === "top";
    return { type: "split", id: splitId, direction, ratio: 0.5, a: first ? pane : target, b: first ? target : pane };
  });
}

/** Whether two layouts put the same panes, showing the same tabs, in the same places — ids of splits and ratios aside. */
function sameArrangement(left: LayoutNode, right: LayoutNode): boolean {
  if (left.type === "pane" || right.type === "pane")
    return left.type === "pane" && right.type === "pane" && left.id === right.id && left.tabId === right.tabId;
  return left.direction === right.direction && sameArrangement(left.a, right.a) && sameArrangement(left.b, right.b);
}

/**
 * A pane carried onto another pane. On an edge it leaves its place and splits
 * the target there, keeping its own id and tab so its page keeps its tree; at
 * the centre the two panes trade tabs, so neither tab leaves the screen. A move
 * that would leave the window as it was returns the layout untouched (ratios
 * included), so callers can tell a real move from a no-op by identity.
 */
export function movePaneInLayout(
  node: LayoutNode,
  paneId: string,
  targetId: string,
  edge: DropEdge,
  splitId: string,
): LayoutNode {
  const moving = findPane(node, paneId);
  const target = findPane(node, targetId);
  if (!moving || !target || moving.id === target.id) return node;
  if (edge === "center") {
    return mapPanes(node, (pane) =>
      pane.id === moving.id
        ? { ...pane, tabId: target.tabId }
        : pane.id === target.id
          ? { ...pane, tabId: moving.tabId }
          : pane,
    );
  }
  const without = removePane(node, moving.id);
  if (!without) return node;
  const next = insertPane(without, target.id, edge, moving, splitId);
  return sameArrangement(next, node) ? node : next;
}

export function setSplitRatio(node: LayoutNode, splitId: string, ratio: number): LayoutNode {
  if (node.type === "pane") return node;
  if (node.id === splitId) return node.ratio === ratio ? node : { ...node, ratio: clampRatio(ratio) };
  const a = setSplitRatio(node.a, splitId, ratio);
  const b = setSplitRatio(node.b, splitId, ratio);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

/** Keeps only panes whose tab still exists, each tab in at most one pane. */
export function pruneLayout(node: LayoutNode | null, tabIds: ReadonlySet<string>): LayoutNode | null {
  if (!node) return null;
  const seen = new Set<string>();
  let next: LayoutNode | null = node;
  for (const pane of panesOf(node)) {
    if (!tabIds.has(pane.tabId) || seen.has(pane.tabId)) next = next ? removePane(next, pane.id) : null;
    else seen.add(pane.tabId);
  }
  return next;
}

/** The pane under a point, from boxes measured when a drag began. */
export function paneAt(point: { x: number; y: number }, panes: ReadonlyArray<{ id: string; rect: Rect }>) {
  return (
    panes.find(
      ({ rect }) =>
        point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height,
    ) ?? null
  );
}

/**
 * Which part of a pane a point is over. The outer third toward an edge splits
 * that way; the middle replaces the pane's tab. Of two candidate edges the
 * nearer one wins, so the corners resolve the way the pointer leans.
 */
export function dropEdgeAt(rect: Rect, point: { x: number; y: number }): DropEdge {
  if (rect.width <= 0 || rect.height <= 0) return "center";
  const fx = (point.x - rect.x) / rect.width;
  const fy = (point.y - rect.y) / rect.height;
  const candidates: Array<[DropEdge, number]> = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  const [edge, distance] = candidates.reduce((best, next) => (next[1] < best[1] ? next : best));
  return distance < 1 / 3 ? edge : "center";
}

/** The box a drop would give the dragged tab, inside the pane's own box. */
export function dropPreviewRect(rect: Rect, edge: DropEdge): Rect {
  switch (edge) {
    case "left":
      return { ...rect, width: rect.width / 2 };
    case "right":
      return { ...rect, x: rect.x + rect.width / 2, width: rect.width / 2 };
    case "top":
      return { ...rect, height: rect.height / 2 };
    case "bottom":
      return { ...rect, y: rect.y + rect.height / 2, height: rect.height / 2 };
    default:
      return rect;
  }
}

/**
 * Parked splits cleaned up against the window: tabs that are gone or on screen
 * leave them, and what is left of a split must still be one (two or more panes).
 */
export function settleParked(
  parked: readonly LayoutNode[],
  layout: LayoutNode | null,
  tabIds: ReadonlySet<string>,
): LayoutNode[] {
  const free = new Set(tabIds);
  for (const pane of panesOf(layout)) free.delete(pane.tabId);
  const settled: LayoutNode[] = [];
  for (const split of parked) {
    const kept = pruneLayout(split, free);
    if (!kept || panesOf(kept).length < 2) continue;
    // A tab lives in one parked split only.
    for (const pane of panesOf(kept)) free.delete(pane.tabId);
    settled.push(kept);
  }
  return settled;
}

/** Reads a persisted layout back, refusing anything that is not a well-formed tree. */
export function parseLayout(value: unknown, depth = 0): LayoutNode | null {
  if (!value || typeof value !== "object" || depth > 8) return null;
  const node = value as Record<string, unknown>;
  if (typeof node.id !== "string" || node.id.length === 0) return null;
  if (node.type === "pane")
    return typeof node.tabId === "string" ? { type: "pane", id: node.id, tabId: node.tabId } : null;
  if (node.type !== "split" || (node.direction !== "row" && node.direction !== "column")) return null;
  const a = parseLayout(node.a, depth + 1);
  const b = parseLayout(node.b, depth + 1);
  if (!a || !b) return a ?? b;
  return { type: "split", id: node.id, direction: node.direction, ratio: clampRatio(Number(node.ratio)), a, b };
}
