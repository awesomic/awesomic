import { describe, expect, test } from "bun:test";
import { evictOldestEntries, pruneRunMapByEvictedIds, pruneVariantHeadsByEvictedIds } from "../variation-eviction";

describe("evictOldestEntries", () => {
  test("returns input unchanged when under cap", () => {
    const input = { a: 1, b: 2 };
    const { next, evicted } = evictOldestEntries(input, 5);
    expect(evicted).toEqual([]);
    expect(next).toBe(input);
  });

  test("evicts oldest insertion-order keys over cap", () => {
    const input: Record<string, number> = {};
    input.a = 1;
    input.b = 2;
    input.c = 3;
    input.d = 4;
    const { next, evicted } = evictOldestEntries(input, 2);
    expect(evicted).toEqual(["a", "b"]);
    expect(Object.keys(next)).toEqual(["c", "d"]);
  });

  test("empty input is a no-op", () => {
    const { next, evicted } = evictOldestEntries({}, 10);
    expect(evicted).toEqual([]);
    expect(next).toEqual({});
  });
});

describe("pruneRunMapByEvictedIds", () => {
  test("removes entries whose runId was evicted", () => {
    const input = { t1: "run-a", t2: "run-b", t3: "run-c" };
    const pruned = pruneRunMapByEvictedIds(input, ["run-a", "run-c"]);
    expect(pruned).toEqual({ t2: "run-b" });
  });

  test("returns input unchanged when evicted list is empty", () => {
    const input = { t1: "run-a" };
    const pruned = pruneRunMapByEvictedIds(input, []);
    expect(pruned).toBe(input);
  });
});

describe("pruneVariantHeadsByEvictedIds", () => {
  test("removes variant heads pointing at evicted runs", () => {
    const input = {
      t1: {
        ui_design_v0: { runId: "run-a", phase: "ui_design_v0" },
        ui_design_v1: { runId: "run-b", phase: "ui_design_v1" },
      },
      t2: {
        ui_design_v0: { runId: "run-c", phase: "ui_design_v0" },
      },
    };
    const pruned = pruneVariantHeadsByEvictedIds(input, ["run-a"]);
    expect(pruned.t1).toEqual({ ui_design_v1: { runId: "run-b", phase: "ui_design_v1" } });
    expect(pruned.t2).toEqual({ ui_design_v0: { runId: "run-c", phase: "ui_design_v0" } });
  });

  test("collapses empty task entries after pruning", () => {
    const input = {
      t1: { ui_design_v0: { runId: "run-a", phase: "ui_design_v0" } },
      t2: { ui_design_v0: { runId: "run-b", phase: "ui_design_v0" } },
    };
    const pruned = pruneVariantHeadsByEvictedIds(input, ["run-a"]);
    expect(pruned.t1).toBeUndefined();
    expect(pruned.t2).toBeDefined();
  });

  test("returns same reference when no heads matched (allows store write skip)", () => {
    const input = { t1: { ui_design_v0: { runId: "run-a", phase: "ui_design_v0" } } };
    const pruned = pruneVariantHeadsByEvictedIds(input, ["run-xyz"]);
    expect(pruned).toBe(input);
  });

  test("empty evicted list short-circuits", () => {
    const input = { t1: { ui_design_v0: { runId: "run-a", phase: "ui_design_v0" } } };
    const pruned = pruneVariantHeadsByEvictedIds(input, []);
    expect(pruned).toBe(input);
  });
});
