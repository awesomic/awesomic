import { describe, expect, test } from "bun:test";
import { KEEP_ALIVE_HIDDEN_TAB_LIMIT, mountedTabIds, stableMountOrder } from "../tab-keep-alive";

const live = (...ids: string[]) => new Set(ids);

describe("mountedTabIds", () => {
  test("puts the active tab first, then the other tabs on screen, then the most recently left", () => {
    expect(mountedTabIds(["c", "b"], ["a", "d"], "d", live("a", "b", "c", "d"), 8)).toEqual(["d", "a", "c", "b"]);
  });

  test("a tab left for another stays mounted, most recent first", () => {
    const first = mountedTabIds([], ["a"], "a", live("a", "b", "c"), 8);
    const second = mountedTabIds(first, ["b"], "b", live("a", "b", "c"), 8);
    const third = mountedTabIds(second, ["c"], "c", live("a", "b", "c"), 8);
    expect(third).toEqual(["c", "b", "a"]);
  });

  test("evicts the least recently used hidden tab beyond the hidden cap", () => {
    expect(mountedTabIds(["c", "b", "a"], ["d"], "d", live("a", "b", "c", "d"), 2)).toEqual(["d", "c", "b"]);
  });

  test("the cap counts hidden tabs only: a split keeps both panes plus the hidden allowance", () => {
    const ids = live("a", "b", "c", "d", "e", "f");
    expect(mountedTabIds(["c", "d", "e", "f"], ["a", "b"], "a", ids, KEEP_ALIVE_HIDDEN_TAB_LIMIT)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  test("keeps at most two hidden tabs, so a long session never holds more than two off-screen pages", () => {
    let mounted: readonly string[] = [];
    const ids = live("a", "b", "c", "d", "e", "f", "g");
    for (const id of ["a", "b", "c", "d", "e", "f", "g"])
      mounted = mountedTabIds(mounted, [id], id, ids, KEEP_ALIVE_HIDDEN_TAB_LIMIT);
    expect(mounted).toEqual(["g", "f", "e"]);
  });

  test("never evicts a tab that is on screen, even with no hidden allowance", () => {
    expect(mountedTabIds(["x"], ["a", "b", "c"], "a", live("a", "b", "c", "x"), 0)).toEqual(["a", "b", "c"]);
  });

  test("drops closed tabs and ignores a missing or unknown active tab", () => {
    expect(mountedTabIds(["gone", "b"], ["a"], null, live("a", "b"), 8)).toEqual(["a", "b"]);
    expect(mountedTabIds([], ["a"], "unknown", live("a"), 8)).toEqual(["a"]);
  });

  test("returns the previous array when nothing changed, so renders stay cheap", () => {
    const previous = ["a", "b"];
    expect(mountedTabIds(previous, ["a"], "a", live("a", "b"), 8)).toBe(previous);
  });
});

describe("stableMountOrder", () => {
  test("keeps existing tabs where they were and appends new ones, so no DOM node moves", () => {
    expect(stableMountOrder(["a", "b", "c"], ["c", "d", "a"])).toEqual(["a", "c", "d"]);
  });

  test("returns the previous array when the set is unchanged", () => {
    const previous = ["a", "b"];
    expect(stableMountOrder(previous, ["b", "a"])).toBe(previous);
  });
});
