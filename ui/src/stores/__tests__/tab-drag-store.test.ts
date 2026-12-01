import { beforeEach, describe, expect, test } from "bun:test";
import { stripSlotAt, useTabDragStore } from "../tab-drag-store";

describe("tab drag store", () => {
  beforeEach(() => useTabDragStore.getState().end());

  test("names the strip slot a carried pane would land before", () => {
    const centers = [50, 150, 250];
    expect(stripSlotAt(10, centers)).toBe(0);
    expect(stripSlotAt(100, centers)).toBe(1);
    expect(stripSlotAt(400, centers)).toBe(3);
    expect(stripSlotAt(10, [])).toBe(0);
  });

  test("remembers which pane a drag carries, and a strip slot and a pane target exclude each other", () => {
    const drag = useTabDragStore.getState();
    drag.begin("b", "pane-b");
    expect(useTabDragStore.getState()).toMatchObject({ tabId: "b", fromPaneId: "pane-b", stripSlot: null });

    drag.setTarget({ paneId: "pane-a", edge: "left" });
    drag.setStripSlot(2);
    expect(useTabDragStore.getState()).toMatchObject({ target: null, stripSlot: 2 });

    drag.setTarget({ paneId: "pane-a", edge: "left" });
    expect(useTabDragStore.getState()).toMatchObject({ target: { paneId: "pane-a", edge: "left" }, stripSlot: null });

    drag.end();
    expect(useTabDragStore.getState()).toMatchObject({ tabId: null, fromPaneId: null, target: null, stripSlot: null });
  });

  test("a drag out of the strip carries no pane", () => {
    useTabDragStore.getState().begin("a");
    expect(useTabDragStore.getState().fromPaneId).toBeNull();
  });
});
