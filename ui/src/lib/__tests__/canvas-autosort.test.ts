import { describe, expect, test } from "bun:test";
import { computeAutoSortedLayout, type SortableItem } from "../canvas-autosort";

describe("computeAutoSortedLayout", () => {
  test("empty input → empty output (safe no-op)", () => {
    expect(computeAutoSortedLayout([])).toEqual([]);
  });

  test("folders sort ahead of files, each group by createdAt", () => {
    const items: SortableItem[] = [
      { id: "file-b", kind: "file", createdAt: "2026-04-22T03:00:00Z" },
      { id: "folder-a", kind: "folder", createdAt: "2026-04-22T02:00:00Z" },
      { id: "file-a", kind: "file", createdAt: "2026-04-22T01:00:00Z" },
      { id: "folder-b", kind: "folder", createdAt: "2026-04-22T04:00:00Z" },
    ];
    const layout = computeAutoSortedLayout(items);
    expect(layout.map((p) => p.id)).toEqual(["folder-a", "folder-b", "file-a", "file-b"]);
  });

  test("each sort key keeps its natural direction when none is given", () => {
    const items: SortableItem[] = [
      { id: "b", kind: "file", createdAt: "", name: "Beta", sizeBytes: 10, updatedAt: "2026-01-02T00:00:00Z" },
      { id: "a", kind: "file", createdAt: "", name: "Alpha", sizeBytes: 30, updatedAt: "2026-01-01T00:00:00Z" },
      { id: "c", kind: "file", createdAt: "", name: "Gamma", sizeBytes: 20, updatedAt: "2026-01-03T00:00:00Z" },
    ];
    const ids = (sortKey: "name" | "date" | "size") => computeAutoSortedLayout(items, { sortKey }).map((p) => p.id);

    expect(ids("name")).toEqual(["a", "b", "c"]);
    expect(ids("date")).toEqual(["c", "b", "a"]);
    expect(ids("size")).toEqual(["a", "c", "b"]);
  });

  test("an explicit direction flips every key", () => {
    const items: SortableItem[] = [
      { id: "b", kind: "file", createdAt: "", name: "Beta", sizeBytes: 10, updatedAt: "2026-01-02T00:00:00Z" },
      { id: "a", kind: "file", createdAt: "", name: "Alpha", sizeBytes: 30, updatedAt: "2026-01-01T00:00:00Z" },
      { id: "c", kind: "file", createdAt: "", name: "Gamma", sizeBytes: 20, updatedAt: "2026-01-03T00:00:00Z" },
    ];
    expect(computeAutoSortedLayout(items, { sortKey: "name", sortDir: "desc" }).map((p) => p.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
    expect(computeAutoSortedLayout(items, { sortKey: "date", sortDir: "asc" }).map((p) => p.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(computeAutoSortedLayout(items, { sortKey: "size", sortDir: "asc" }).map((p) => p.id)).toEqual([
      "b",
      "c",
      "a",
    ]);
  });

  test("folders carry no size or date, so the name tiebreak orders them and still flips", () => {
    const items: SortableItem[] = [
      { id: "zulu", kind: "folder", createdAt: "", name: "Zulu" },
      { id: "alpha", kind: "folder", createdAt: "", name: "Alpha" },
      { id: "mike", kind: "folder", createdAt: "", name: "Mike" },
    ];
    expect(computeAutoSortedLayout(items, { sortKey: "kind" }).map((p) => p.id)).toEqual(["alpha", "mike", "zulu"]);
    expect(computeAutoSortedLayout(items, { sortKey: "kind", sortDir: "desc" }).map((p) => p.id)).toEqual([
      "zulu",
      "mike",
      "alpha",
    ]);
    // Size has no meaning for a folder, so its natural desc still reads as a
    // reversed name order rather than as an arbitrary input order.
    expect(computeAutoSortedLayout(items, { sortKey: "size" }).map((p) => p.id)).toEqual(["zulu", "mike", "alpha"]);
    expect(computeAutoSortedLayout(items, { sortKey: "size", sortDir: "asc" }).map((p) => p.id)).toEqual([
      "alpha",
      "mike",
      "zulu",
    ]);
  });

  test("snaps to a 4-column grid with default slot size + padding", () => {
    const items: SortableItem[] = Array.from({ length: 5 }, (_, i) => ({
      id: `f${i}`,
      kind: "file" as const,
      createdAt: `2026-04-22T0${i}:00:00Z`,
    }));
    const layout = computeAutoSortedLayout(items);
    // Default: slot 280 + gap 24 + padding 24 → step 304
    expect(layout[0]).toMatchObject({ x: 24, y: 24, w: 280, h: 200 });
    expect(layout[1]).toMatchObject({ x: 328, y: 24 });
    expect(layout[3]).toMatchObject({ x: 936, y: 24 });
    // 5th item wraps to next row: y = padding + slotHeight + gap = 248
    expect(layout[4]).toMatchObject({ x: 24, y: 248 });
  });

  test("respects custom column count + slot dimensions", () => {
    const items: SortableItem[] = Array.from({ length: 3 }, (_, i) => ({
      id: `f${i}`,
      kind: "file" as const,
      createdAt: "2026-04-22T00:00:00Z",
    }));
    const layout = computeAutoSortedLayout(items, {
      slotWidth: 200,
      slotHeight: 150,
      gap: 10,
      padding: 0,
      columns: 2,
    });
    // item[2] wraps because columns=2
    expect(layout[2]).toMatchObject({ x: 0, y: 160 });
  });

  test("packs variable-size tiles without overlapping the next row", () => {
    const items: SortableItem[] = [
      { id: "wide", kind: "folder", createdAt: "2026-04-22T00:00:00Z", w: 760, h: 900 },
      { id: "small", kind: "folder", createdAt: "2026-04-22T01:00:00Z", w: 300, h: 200 },
      { id: "file", kind: "file", createdAt: "2026-04-22T02:00:00Z", w: 240, h: 180 },
    ];
    const layout = computeAutoSortedLayout(items, {
      slotWidth: 280,
      slotHeight: 200,
      gap: 24,
      padding: 24,
      columns: 4,
    });

    expect(layout[0]).toMatchObject({ id: "wide", x: 24, y: 24, w: 760, h: 900 });
    expect(layout[1]).toMatchObject({ id: "small", x: 808, y: 24 });
    expect(layout[2]).toMatchObject({ id: "file", x: 1132, y: 24 });
  });

  test("places wide generated artifacts in two disciplined columns instead of a vertical strip", () => {
    const items: SortableItem[] = Array.from({ length: 3 }, (_, i) => ({
      id: `generated-${i}`,
      kind: "file" as const,
      createdAt: `2026-04-22T0${i}:00:00Z`,
      w: 720,
      h: 540,
    }));

    const layout = computeAutoSortedLayout(items);

    expect(layout[0]).toMatchObject({ id: "generated-0", x: 24, y: 24 });
    expect(layout[1]).toMatchObject({ id: "generated-1", x: 768, y: 24 });
    expect(layout[2]).toMatchObject({ id: "generated-2", x: 24, y: 588 });
  });

  test("deterministic: identical input → identical output", () => {
    const items: SortableItem[] = [
      { id: "a", kind: "folder", createdAt: "2026-04-22T00:00:00Z" },
      { id: "b", kind: "file", createdAt: "2026-04-22T01:00:00Z" },
    ];
    const first = computeAutoSortedLayout(items);
    const second = computeAutoSortedLayout(items);
    expect(first).toEqual(second);
  });

  test("ties on createdAt preserve input order (stable sort)", () => {
    // String.prototype.localeCompare + Array.prototype.sort are both
    // stable on Bun's engine — this test locks the assumption so a
    // future runtime swap breaks loudly rather than silently re-ordering.
    const items: SortableItem[] = [
      { id: "one", kind: "file", createdAt: "2026-04-22T00:00:00Z" },
      { id: "two", kind: "file", createdAt: "2026-04-22T00:00:00Z" },
      { id: "three", kind: "file", createdAt: "2026-04-22T00:00:00Z" },
    ];
    const layout = computeAutoSortedLayout(items);
    expect(layout.map((p) => p.id)).toEqual(["one", "two", "three"]);
  });
});
