import { create } from "zustand";
import type { DropEdge } from "./tabs-layout";

export type PaneDropTarget = { paneId: string; edge: DropEdge };

/** Marks the tab strip, so a pane carried over it can find the strip and its chips. */
export const TAB_STRIP_ATTR = "data-tab-strip";

/**
 * The strip slot a carried pane would land in: the number of chips whose centre
 * lies left of the pointer, so the tab goes just before the chip at that index.
 */
export function stripSlotAt(x: number, chipCenters: readonly number[]): number {
  return chipCenters.filter((center) => center < x).length;
}

interface TabDragState {
  /** The tab being carried — out of the strip, or by its pane's handle — or null when none is. */
  tabId: string | null;
  /** The pane being carried by its handle; null when the drag began in the strip. */
  fromPaneId: string | null;
  /** Where releasing now would put it; null over nothing that accepts it. */
  target: PaneDropTarget | null;
  /**
   * A carried pane over the strip: releasing puts it back as a tab, just before
   * the chip at this index (tabs.length = the end). Null anywhere else.
   */
  stripSlot: number | null;
  begin: (tabId: string, fromPaneId?: string) => void;
  setTarget: (target: PaneDropTarget | null) => void;
  setStripSlot: (slot: number | null) => void;
  end: () => void;
}

/**
 * The one tab drag in flight, shared by whatever starts it (the strip, a pane's
 * handle) and the surfaces that draw where it will land (the pane workspace, the
 * strip). Only the target lives here — the pointer position changes every frame
 * and is written straight to the ghost's style, so nothing re-renders while the
 * pointer merely moves. A target on a pane and a slot in the strip exclude each other.
 */
export const useTabDragStore = create<TabDragState>()((set) => ({
  tabId: null,
  fromPaneId: null,
  target: null,
  stripSlot: null,
  begin: (tabId, fromPaneId) => set({ tabId, fromPaneId: fromPaneId ?? null, target: null, stripSlot: null }),
  setTarget: (target) =>
    set((state) => {
      const same = state.target?.paneId === target?.paneId && state.target?.edge === target?.edge;
      if (same && (target === null || state.stripSlot === null)) return state;
      return target ? { target, stripSlot: null } : { target };
    }),
  setStripSlot: (stripSlot) =>
    set((state) => {
      if (state.stripSlot === stripSlot) return state;
      return stripSlot === null ? { stripSlot } : { stripSlot, target: null };
    }),
  end: () => set({ tabId: null, fromPaneId: null, target: null, stripSlot: null }),
}));
