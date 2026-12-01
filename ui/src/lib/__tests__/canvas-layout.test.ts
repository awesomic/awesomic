import { describe, expect, it } from "bun:test";
import type { CanvasItem } from "@/api/canvas";
import type { ProjectFile } from "@/api/files";
import {
  CELL_H,
  CELL_W,
  composePlacements,
  getCanvasFileSize,
  getFolderCanvasSize,
  getFolderChildRects,
  isFolderPreviewFile,
  isSvgProjectFile,
  type LooseGridItem,
  layoutLooseAroundPinned,
  normaliseDragRect,
  type PersistCandidate,
  rectsIntersect,
  selectLooseLayoutToPersist,
  separateHorizontalOverlaps,
  shouldPreviewFileOnCanvas,
  sortFolderFilesForCanvas,
} from "../canvas-layout";

function makeFile(id: string, overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id,
    projectId: "p",
    parentFolderId: null,
    kind: "file",
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 1024,
    storagePath: `blobs/${id}`,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makePin(fileId: string, x: number, y: number): CanvasItem {
  return {
    id: `pin-${fileId}`,
    projectId: "p",
    itemKind: "file",
    itemId: fileId,
    x,
    y,
    w: 300,
    h: 220,
    z: 1,
    rotation: 0,
    locked: false,
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
  };
}

describe("composePlacements", () => {
  it("reserves a saved pin even when its file follows an unpinned file", () => {
    const out = composePlacements([makeFile("loose"), makeFile("pin")], [makePin("pin", 80, 80)]);
    expect(out[1]).toMatchObject({ x: 80, y: 80, pinned: true });
    const [loose, pin] = out;
    if (!loose || !pin) throw new Error("missing placement");
    expect(rectsIntersect(loose, pin)).toBe(false);
  });

  it("composes 100,000 files around one saved pin without overlaps", () => {
    const out = composePlacements(
      Array.from({ length: 100_000 }, (_, i) => makeFile(`f${i}`)),
      [makePin("f0", 80, 80)],
    );
    const pin = out[0];
    if (!pin) throw new Error("missing pin");
    expect(pin).toMatchObject({ x: 80, y: 80, w: 300, h: 220, pinned: true });
    expect(out).toHaveLength(100_000);
    expect(out.slice(1).every((item) => !rectsIntersect(item, pin))).toBe(true);
    expect(out.at(-1)).toMatchObject({
      x: 80 + (100_004 % 6) * (CELL_W + 24),
      y: 80 + Math.floor(100_004 / 6) * (CELL_H + 24),
    });
  });

  it("keeps an unpinned grid row-major past the old slot-search bound", () => {
    const placements = composePlacements(
      Array.from({ length: 1_202 }, (_, i) => makeFile(`f${i}`)),
      [],
    );
    expect(placements[1_201]).toMatchObject({ x: 80 + CELL_W + 24, y: 80 + 200 * (CELL_H + 24) });
  });

  it("composes all 100,000 unpinned files into the same six-column grid", () => {
    const placements = composePlacements(
      Array.from({ length: 100_000 }, (_, i) => makeFile(`f${i}`)),
      [],
    );
    expect(placements).toHaveLength(100_000);
    expect(placements.at(-1)).toMatchObject({
      fileId: "f99999",
      x: 80 + (99_999 % 6) * (CELL_W + 24),
      y: 80 + Math.floor(99_999 / 6) * (CELL_H + 24),
      pinned: false,
    });
  });

  it("uses pinned coords for files that have a canvas_items row", () => {
    const files = [makeFile("a"), makeFile("b")];
    const items = [makePin("a", 500, 600)];
    const placements = composePlacements(files, items);
    const a = placements.find((p) => p.fileId === "a");
    const b = placements.find((p) => p.fileId === "b");
    expect(a).toEqual({ fileId: "a", x: 500, y: 600, w: 300, h: 220, z: 1, pinned: true });
    expect(b?.pinned).toBe(false);
  });

  it("auto-places unpinned files in a 6-column grid", () => {
    const files = Array.from({ length: 13 }, (_, i) => makeFile(`f${i}`));
    const placements = composePlacements(files, []);
    // Each row has COLUMNS=6 tiles.
    expect(placements[0]?.x).toBe(placements[6]?.x); // col 0, row 0 vs col 0, row 1
    expect(placements[0]?.y).toBeLessThan(placements[6]?.y ?? Infinity);
    expect(placements.every((p) => !p.pinned)).toBe(true);
  });

  it("skips auto-indexing for pinned files so the grid doesn't gap", () => {
    // One pinned + two auto. Auto tiles should land at index 0 and index 1.
    const files = [makeFile("pinned"), makeFile("auto-1"), makeFile("auto-2")];
    const items = [makePin("pinned", 1000, 1000)];
    const placements = composePlacements(files, items);
    const auto1 = placements.find((p) => p.fileId === "auto-1");
    const auto2 = placements.find((p) => p.fileId === "auto-2");
    expect(auto1?.x).toBe(80); // first auto-slot
    expect(auto2?.x).toBe(80 + CELL_W + 24); // origin + one (CELL_W + GUTTER) stride
  });

  it("skips files that belong to a folder — they render inside the folder, not on canvas root", () => {
    const files = [makeFile("root-1"), makeFile("in-folder", { parentFolderId: "folder-xyz" }), makeFile("root-2")];
    const placements = composePlacements(files, []);
    expect(placements.map((p) => p.fileId)).toEqual(["root-1", "root-2"]);
    // Auto grid still starts at column 0 — the filtered-out file must not
    // consume an auto slot, otherwise root tiles would have a phantom gap.
    expect(placements[0]?.x).toBe(80);
    expect(placements[1]?.x).toBe(80 + CELL_W + 24); // origin + one (CELL_W + GUTTER) stride
  });

  it("gives generated artifacts the same uniform cell as every other kind", () => {
    const generated = makeFile("generated", { kind: "generated_artifact", mimeType: "text/html" });
    const [placement] = composePlacements([generated], []);
    expect(placement).toMatchObject({ fileId: "generated", w: CELL_W, h: CELL_H });
  });

  it("keeps a pinned file at its pin coords and honors the pin footprint", () => {
    const generated = makeFile("generated", { kind: "generated_artifact", mimeType: "text/html" });
    const pin = makePin("generated", 100, 200);
    pin.w = 300;
    pin.h = 220;
    const [placement] = composePlacements([generated], [pin]);
    expect(placement).toMatchObject({ x: 100, y: 200, w: 300, h: 220, pinned: true });
  });

  it("places new unpinned files in open canvas slots instead of covering pinned content", () => {
    const generated = makeFile("generated", { kind: "generated_artifact", mimeType: "text/html" });
    const auto1 = makeFile("auto-1");
    const auto2 = makeFile("auto-2");
    const pin = makePin("generated", 80, 80);
    pin.w = 300;
    pin.h = 220;

    const placements = composePlacements([generated, auto1, auto2], [pin]);

    const pinned = placements.find((p) => p.fileId === "generated");
    expect(pinned).toMatchObject({ x: 80, y: 80, w: 300, h: 220, pinned: true });

    const autos = [placements.find((p) => p.fileId === "auto-1"), placements.find((p) => p.fileId === "auto-2")];
    for (const auto of autos) {
      expect(auto?.pinned).toBe(false);
      // Auto tiles flow into open slots that clear the pinned footprint.
      expect(auto && pinned && rectsIntersect(auto, pinned)).toBe(false);
    }
  });
});

describe("getCanvasFileSize", () => {
  // Finder uniform grid: every kind renders in the same icon cell, so the
  // footprint is independent of file kind (CELL_W/CELL_H in canvas-layout).
  it("returns the uniform icon cell for every file kind", () => {
    const cell = { w: CELL_W, h: CELL_H };
    expect(getCanvasFileSize(makeFile("generated", { kind: "generated_artifact" }))).toEqual(cell);
    expect(getCanvasFileSize(makeFile("link", { kind: "link" }))).toEqual(cell);
    expect(getCanvasFileSize(makeFile("image", { mimeType: "image/png" }))).toEqual(cell);
    expect(getCanvasFileSize(makeFile("doc", { mimeType: "application/pdf" }))).toEqual(cell);
  });
});

describe("sortFolderFilesForCanvas", () => {
  it("keeps regular files above generated artifacts while preserving order inside each group", () => {
    const generatedA = makeFile("generated-a", { kind: "generated_artifact" });
    const image = makeFile("image", { mimeType: "image/png" });
    const generatedB = makeFile("generated-b", { kind: "generated_artifact" });
    const link = makeFile("link", { kind: "link" });

    expect(sortFolderFilesForCanvas([generatedA, image, generatedB, link]).map((file) => file.id)).toEqual([
      "image",
      "link",
      "generated-a",
      "generated-b",
    ]);
  });
});

describe("getFolderCanvasSize", () => {
  it("expands a folder that contains a generated artifact preview", () => {
    const size = getFolderCanvasSize([makeFile("generated", { kind: "generated_artifact", parentFolderId: "folder" })]);
    expect(size).toEqual({ w: 760, h: 392 });
  });

  it("keeps folders with only regular rows compact", () => {
    const size = getFolderCanvasSize([
      makeFile("a", { mimeType: "application/pdf", parentFolderId: "folder" }),
      makeFile("b", { mimeType: "text/plain", parentFolderId: "folder" }),
    ]);
    expect(size).toEqual({ w: 300, h: 122 });
  });

  it("uses measured generated artifact heights when available", () => {
    const generated = makeFile("generated", { kind: "generated_artifact", parentFolderId: "folder" });
    const size = getFolderCanvasSize([generated], new Map([[generated.id, 1200]]));
    expect(size).toEqual({ w: 760, h: 1252 });
  });

  it("expands a folder that contains image and html previews", () => {
    const size = getFolderCanvasSize([
      makeFile("image", { mimeType: "image/svg+xml", parentFolderId: "folder" }),
      makeFile("html", { mimeType: "text/html", name: "sample.html", parentFolderId: "folder" }),
    ]);
    expect(size).toEqual({ w: 760, h: 778 });
  });
});

describe("getFolderChildRects", () => {
  it("lays out folder children in the same vertical order as the folder list", () => {
    const regular = makeFile("regular", { mimeType: "application/pdf", parentFolderId: "folder" });
    const generated = makeFile("generated", { kind: "generated_artifact", parentFolderId: "folder" });

    const rects = getFolderChildRects({ x: 100, y: 200, w: 760, h: 500 }, [regular, generated]);

    expect(rects.get("regular")).toEqual({ x: 108, y: 252, w: 744, h: 32 });
    expect(rects.get("generated")).toEqual({ x: 108, y: 290, w: 744, h: 340 });
  });

  it("uses measured generated heights for child drag geometry", () => {
    const generated = makeFile("generated", { kind: "generated_artifact", parentFolderId: "folder" });

    const rects = getFolderChildRects({ x: 40, y: 80, w: 900, h: 1400 }, [generated], new Map([[generated.id, 1180]]));

    expect(rects.get("generated")).toEqual({ x: 48, y: 132, w: 884, h: 1180 });
  });
});

describe("isFolderPreviewFile", () => {
  it("previews generated artifacts, images, and html files in folders", () => {
    expect(isFolderPreviewFile(makeFile("generated", { kind: "generated_artifact" }))).toBe(true);
    expect(isFolderPreviewFile(makeFile("image", { mimeType: "image/png" }))).toBe(true);
    expect(isFolderPreviewFile(makeFile("html", { mimeType: "text/html", name: "x.html" }))).toBe(true);
    expect(isFolderPreviewFile(makeFile("uploaded-html", { mimeType: "text/plain", name: "x.html" }))).toBe(true);
    expect(isFolderPreviewFile(makeFile("pdf", { mimeType: "application/pdf" }))).toBe(false);
  });
});

describe("isSvgProjectFile", () => {
  it("detects SVG files by MIME type or extension", () => {
    expect(isSvgProjectFile(makeFile("svg-mime", { name: "logo", mimeType: "image/svg+xml" }))).toBe(true);
    expect(isSvgProjectFile(makeFile("svg-name", { name: "logo.svg", mimeType: "application/octet-stream" }))).toBe(
      true,
    );
    expect(isSvgProjectFile(makeFile("png", { name: "logo.png", mimeType: "image/png" }))).toBe(false);
  });
});

describe("shouldPreviewFileOnCanvas", () => {
  it("lets a shared label collapse previewable files to compact rows", () => {
    expect(shouldPreviewFileOnCanvas(makeFile("image", { mimeType: "image/png" }))).toBe(true);
    expect(
      shouldPreviewFileOnCanvas(makeFile("image", { mimeType: "image/png", labels: ["canvas_preview_hidden"] })),
    ).toBe(false);
  });
});

describe("separateHorizontalOverlaps", () => {
  it("pushes same-row folders to the right when an expanded folder would cover them", () => {
    const areas = [
      { id: "wide", x: 40, y: 300, w: 760, h: 468 },
      { id: "covered", x: 344, y: 300, w: 300, h: 200 },
    ];
    expect(separateHorizontalOverlaps(areas, 24)).toEqual([
      { id: "wide", x: 40, y: 300, w: 760, h: 468 },
      { id: "covered", x: 824, y: 300, w: 300, h: 200 },
    ]);
  });

  it("leaves folders alone when their vertical ranges do not overlap", () => {
    const areas = [
      { id: "wide", x: 40, y: 300, w: 760, h: 200 },
      { id: "next-row", x: 344, y: 540, w: 300, h: 200 },
    ];
    expect(separateHorizontalOverlaps(areas, 24)[1]?.x).toBe(344);
  });
});

describe("rectsIntersect", () => {
  it("returns true when rects overlap", () => {
    expect(rectsIntersect({ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 50, w: 100, h: 100 })).toBe(true);
  });

  it("returns false when rects are disjoint", () => {
    expect(rectsIntersect({ x: 0, y: 0, w: 10, h: 10 }, { x: 100, y: 100, w: 10, h: 10 })).toBe(false);
  });

  it("returns false for edge-touching rects (no overlap, exact touch)", () => {
    expect(rectsIntersect({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(false);
  });
});

describe("normaliseDragRect", () => {
  it("handles drag in any direction", () => {
    expect(normaliseDragRect({ x: 100, y: 100 }, { x: 50, y: 60 })).toEqual({
      x: 50,
      y: 60,
      w: 50,
      h: 40,
    });
    expect(normaliseDragRect({ x: 10, y: 20 }, { x: 30, y: 40 })).toEqual({
      x: 10,
      y: 20,
      w: 20,
      h: 20,
    });
  });
});

describe("layoutLooseAroundPinned", () => {
  const OPTS = { cellW: CELL_W, cellH: CELL_H, gap: 24, padding: 24, maxRowWidth: 450 };
  it("lays out 100,000 files around one saved pin", () => {
    const items = Array.from({ length: 99_999 }, (_, i) => loose(String(i).padStart(6, "0"), "file", "2026-01-01"));
    const pin = pinned("pin", "file", 24 + CELL_W + 24, 24);
    const out = layoutLooseAroundPinned([pin, ...items], OPTS);
    expect(out).toHaveLength(100_000);
    const savedPin = out[0];
    if (!savedPin) throw new Error("missing pin");
    expect(savedPin).toMatchObject({ id: pin.id, x: pin.x, y: pin.y, w: pin.w, h: pin.h, pinned: true });
    expect(out.slice(1).every((item) => !rectsIntersect(item, savedPin))).toBe(true);
    expect(out.at(-1)).toMatchObject({ x: 24, y: 24 + Math.floor(99_999 / 3) * (CELL_H + 24) });
  });

  it("skips a tall pin and ignores pins outside the grid without enumerating their area", () => {
    const out = layoutLooseAroundPinned(
      [
        { ...pinned("tall", "folder", 24, 24), h: 1_000_000_000 },
        { ...pinned("outside", "file", -10_000, -10_000), w: 120, h: 116 },
        loose("a", "file", "2026-01-01"),
        loose("b", "file", "2026-01-02"),
        loose("c", "file", "2026-01-03"),
      ],
      OPTS,
    );
    expect(out.slice(2).map(({ x, y }) => ({ x, y }))).toEqual([
      { x: 168, y: 24 },
      { x: 312, y: 24 },
      { x: 168, y: 164 },
    ]);
  });
  it("keeps uniform unpinned items row-major past the old slot-search bound", () => {
    const items = Array.from({ length: 602 }, (_, i) => loose(String(i).padStart(6, "0"), "file", "2026-01-01"));
    const out = layoutLooseAroundPinned(items, OPTS);
    expect(out[601]).toMatchObject({ x: 24 + CELL_W + 24, y: 24 + 200 * (CELL_H + 24) });
  });

  it("lays out all 100,000 uniform unpinned files without a search-row ceiling", () => {
    const items = Array.from({ length: 100_000 }, (_, i) => loose(String(i).padStart(6, "0"), "file", "2026-01-01"));
    const out = layoutLooseAroundPinned(items, OPTS);
    expect(out).toHaveLength(100_000);
    expect(out.at(-1)).toMatchObject({
      id: "099999",
      x: 24 + (99_999 % 3) * (CELL_W + 24),
      y: 24 + Math.floor(99_999 / 3) * (CELL_H + 24),
      pinned: false,
    });
  });

  it("still checks collisions for non-uniform unpinned footprints", () => {
    const out = layoutLooseAroundPinned(
      [{ ...loose("wide", "file", "2026-01-01"), w: CELL_W * 2 + 24 }, loose("next", "file", "2026-01-02")],
      OPTS,
    );
    expect(out[0]).toMatchObject({ x: 24, y: 24, w: CELL_W * 2 + 24 });
    expect(out[1]).toMatchObject({ x: 24 + 2 * (CELL_W + 24), y: 24 });
    expect(noOverlaps(out)).toBe(true);
  });
  // stride = cellW(120)+gap(24) = 144; cols at x = 24, 168, 312; col=3 (x=456)
  // would end at 576 > padding+maxRowWidth(474) → wraps → exactly 3 columns.
  const COL_X = [24, 168, 312];
  const ROW_Y = [24, 164]; // 24, 24 + cellH(116) + gap(24)

  function loose(id: string, kind: "folder" | "file", createdAt: string): LooseGridItem {
    return { id, kind, pinned: false, w: CELL_W, h: CELL_H, createdAt };
  }
  function pinned(id: string, kind: "folder" | "file", x: number, y: number): LooseGridItem {
    return { id, kind, pinned: true, x, y, w: CELL_W, h: CELL_H, createdAt: "2026-01-01T00:00:00.000Z" };
  }

  function noOverlaps(rects: { x: number; y: number; w: number; h: number }[]): boolean {
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        if (rectsIntersect(rects[i]!, rects[j]!)) return false;
      }
    }
    return true;
  }

  it("returns empty for empty input", () => {
    expect(layoutLooseAroundPinned([], OPTS)).toEqual([]);
  });

  it("lays loose items in a tidy grid, folders-first then createdAt ASC, wrapping at maxRowWidth", () => {
    const items: LooseGridItem[] = [
      loose("file-b", "file", "2026-04-02T00:00:00.000Z"),
      loose("file-a", "file", "2026-04-01T00:00:00.000Z"),
      loose("folder-y", "folder", "2026-03-02T00:00:00.000Z"),
      loose("folder-x", "folder", "2026-03-01T00:00:00.000Z"),
      loose("file-c", "file", "2026-04-03T00:00:00.000Z"),
    ];
    const out = layoutLooseAroundPinned(items, OPTS);
    // Order: folders by createdAt ASC, then files by createdAt ASC.
    expect(out.map((p) => p.id)).toEqual(["folder-x", "folder-y", "file-a", "file-b", "file-c"]);
    // Row-major grid into 3 columns.
    expect(out[0]).toMatchObject({ x: COL_X[0], y: ROW_Y[0] });
    expect(out[1]).toMatchObject({ x: COL_X[1], y: ROW_Y[0] });
    expect(out[2]).toMatchObject({ x: COL_X[2], y: ROW_Y[0] });
    expect(out[3]).toMatchObject({ x: COL_X[0], y: ROW_Y[1] });
    expect(out[4]).toMatchObject({ x: COL_X[1], y: ROW_Y[1] });
    expect(noOverlaps(out)).toBe(true);
  });

  it("keeps pinned items at their saved coords and flows loose around them", () => {
    const pinnedAt = pinned("folder-pin", "folder", COL_X[1]!, ROW_Y[0]!);
    const items: LooseGridItem[] = [
      pinnedAt,
      loose("file-a", "file", "2026-04-01T00:00:00.000Z"),
      loose("file-b", "file", "2026-04-02T00:00:00.000Z"),
      loose("file-c", "file", "2026-04-03T00:00:00.000Z"),
    ];
    const out = layoutLooseAroundPinned(items, OPTS);
    const pin = out.find((p) => p.id === "folder-pin")!;
    expect(pin).toMatchObject({ x: COL_X[1], y: ROW_Y[0], pinned: true });
    // No loose item overlaps the pinned rect.
    const looseOut = out.filter((p) => !p.pinned);
    for (const p of looseOut) {
      expect(rectsIntersect(p, pin)).toBe(false);
    }
    // The whole layout is overlap-free.
    expect(noOverlaps(out)).toBe(true);
  });

  it("unifies folders and files into one grid with no folder↔file overlap (two-origin regression guard)", () => {
    const items: LooseGridItem[] = [
      loose("folder-x", "folder", "2026-03-01T00:00:00.000Z"),
      loose("folder-y", "folder", "2026-03-02T00:00:00.000Z"),
      loose("file-a", "file", "2026-04-01T00:00:00.000Z"),
      loose("file-b", "file", "2026-04-02T00:00:00.000Z"),
      loose("file-c", "file", "2026-04-03T00:00:00.000Z"),
    ];
    const out = layoutLooseAroundPinned(items, OPTS);
    expect(noOverlaps(out)).toBe(true);
    // Every folder sits before every file in reading order (row-major).
    const folderCells = out.filter((p) => p.kind === "folder");
    const fileCells = out.filter((p) => p.kind === "file");
    expect(folderCells.length).toBe(2);
    expect(fileCells.length).toBe(3);
  });

  it("is deterministic for the same input", () => {
    const items: LooseGridItem[] = [
      pinned("p1", "file", 600, 600),
      loose("folder-x", "folder", "2026-03-01T00:00:00.000Z"),
      loose("file-a", "file", "2026-04-01T00:00:00.000Z"),
      loose("file-b", "file", "2026-04-02T00:00:00.000Z"),
    ];
    const a = layoutLooseAroundPinned(items, OPTS);
    const b = layoutLooseAroundPinned(items, OPTS);
    expect(a).toEqual(b);
  });
});

describe("selectLooseLayoutToPersist", () => {
  function cand(kind: "folder" | "file", id: string, x: number, y: number, pinned = false): PersistCandidate {
    return { key: `${kind}:${id}`, kind, id, x, y, w: CELL_W, h: CELL_H, pinned };
  }

  it("returns every loose tile when nothing is excluded", () => {
    const out = selectLooseLayoutToPersist([cand("file", "a", 24, 24), cand("folder", "x", 168, 24)], {
      excludeKeys: new Set(),
    });
    expect(out.map((c) => c.key)).toEqual(["folder:x", "file:a"]);
  });

  it("drops already-pinned tiles (they keep their saved coords)", () => {
    const out = selectLooseLayoutToPersist([cand("file", "a", 24, 24, true), cand("file", "b", 168, 24)], {
      excludeKeys: new Set(),
    });
    expect(out.map((c) => c.key)).toEqual(["file:b"]);
  });

  it("excludes the dragged group and virtual-figma keys", () => {
    const out = selectLooseLayoutToPersist(
      [cand("file", "dragged", 24, 24), cand("file", "figma", 168, 24), cand("file", "keep", 312, 24)],
      { excludeKeys: new Set(["file:dragged", "file:figma"]) },
    );
    expect(out.map((c) => c.key)).toEqual(["file:keep"]);
  });

  it("orders folders-first then reading order (y, x, id)", () => {
    const out = selectLooseLayoutToPersist(
      [
        cand("file", "f2", 168, 164),
        cand("file", "f1", 24, 164),
        cand("folder", "d2", 168, 24),
        cand("folder", "d1", 24, 24),
        cand("file", "f0", 24, 24),
      ],
      { excludeKeys: new Set() },
    );
    expect(out.map((c) => c.id)).toEqual(["d1", "d2", "f0", "f1", "f2"]);
  });

  it("preserves each tile's current coords (freeze in place)", () => {
    const out = selectLooseLayoutToPersist([cand("file", "a", 312, 164)], { excludeKeys: new Set() });
    expect(out[0]).toMatchObject({ x: 312, y: 164, w: CELL_W, h: CELL_H });
  });
});
