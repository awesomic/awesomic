import { describe, expect, test } from "bun:test";
import type { CanvasItem } from "@/api/canvas";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import type { FolderIconAreaProps } from "@/components/canvas/FolderIconLayer";
import {
  buildArrangedGridLayout,
  buildDefaultGridLayout,
  fileContentKind,
  toBytes,
} from "@/components/canvas/project-canvas-grid-layout";
import { CELL_H, CELL_W, type TilePlacement } from "@/lib/canvas-layout";

const area = (id: string, name: string, x = 0, y = 0): FolderIconAreaProps => ({
  id,
  name,
  x,
  y,
  w: CELL_W,
  h: CELL_H,
  childCount: 0,
});

const folder = (id: string, name: string, createdAt: string): ProjectFolder =>
  ({ id, name, createdAt, parentFolderId: null }) as ProjectFolder;

const file = (id: string, name: string, sizeBytes: number | string | null, createdAt: string): ProjectFile =>
  ({
    id,
    name,
    sizeBytes,
    createdAt,
    updatedAt: createdAt,
    kind: "file",
    mimeType: "text/plain",
    parentFolderId: null,
  }) as unknown as ProjectFile;

const place = (fileId: string, opts: Partial<TilePlacement> = {}): TilePlacement => ({
  fileId,
  x: 0,
  y: 0,
  w: CELL_W,
  h: CELL_H,
  z: 0,
  pinned: false,
  ...opts,
});

/** Reading order: top-to-bottom, then left-to-right within a row. */
const readingOrder = (items: Array<{ id: string; x: number; y: number }>) =>
  [...items].sort((a, b) => a.y - b.y || a.x - b.x).map((i) => i.id);

const FILES = [
  file("f-big", "Alpha.md", 4000, "2026-01-01T00:00:00Z"),
  file("f-mid", "Echo.json", 3000, "2026-01-02T00:00:00Z"),
  file("f-small", "Delta.png", 500, "2026-01-03T00:00:00Z"),
];
const FILES_BY_ID = new Map(FILES.map((f) => [f.id, f]));
const AREAS = [area("d-1", "Brand"), area("d-2", "Research")];
const FOLDERS = [folder("d-1", "Brand", "2026-01-05T00:00:00Z"), folder("d-2", "Research", "2026-01-04T00:00:00Z")];
const PLACEMENTS = FILES.map((f) => place(f.id));

const arrange = (over: Partial<Parameters<typeof buildArrangedGridLayout>[0]> = {}) =>
  buildArrangedGridLayout({
    folderIconAreas: AREAS,
    folders: FOLDERS,
    displayPlacements: PLACEMENTS,
    filesById: FILES_BY_ID,
    searchTrim: "",
    sourceFilter: "all",
    sortKey: "size",
    sortDir: "desc",
    // One column, so reading order is unambiguous.
    containerWidth: CELL_W + 48,
    ...over,
  });

describe("buildArrangedGridLayout", () => {
  test("folders lead, then files in the chosen key and direction", () => {
    const desc = arrange();
    // Folders carry no size, so their key comparison always ties and the name
    // tiebreak is what the direction flips: Research before Brand under desc.
    expect(readingOrder(desc.folderAreas)).toEqual(["d-2", "d-1"]);
    expect(readingOrder(desc.filePlacements.map((p) => ({ ...p, id: p.fileId })))).toEqual([
      "f-big",
      "f-mid",
      "f-small",
    ]);

    const asc = arrange({ sortDir: "asc" });
    expect(readingOrder(asc.folderAreas)).toEqual(["d-1", "d-2"]);
    expect(readingOrder(asc.filePlacements.map((p) => ({ ...p, id: p.fileId })))).toEqual([
      "f-small",
      "f-mid",
      "f-big",
    ]);
  });

  test("every folder sits above every file", () => {
    const layout = arrange();
    const lowestFolder = Math.max(...layout.folderAreas.map((a) => a.y));
    const highestFile = Math.min(...layout.filePlacements.map((p) => p.y));
    expect(lowestFolder).toBeLessThan(highestFile);
  });

  test("search filters folders and files; the source filter never hides folders", () => {
    const searched = arrange({ searchTrim: "delta" });
    expect(searched.folderAreas).toEqual([]);
    expect(searched.filePlacements.map((p) => p.fileId)).toEqual(["f-small"]);

    const generatedOnly = arrange({ sourceFilter: "generated" });
    expect(readingOrder(generatedOnly.folderAreas)).toEqual(["d-2", "d-1"]);
    expect(generatedOnly.filePlacements).toEqual([]);
  });

  test("an arranged tile is never reported as pinned, whatever it came in as", () => {
    const layout = arrange({
      displayPlacements: PLACEMENTS.map((p) => place(p.fileId, { pinned: true, x: 900, y: 900 })),
    });
    expect(layout.filePlacements.every((p) => p.pinned === false)).toBe(true);
    expect(layout.filePlacements.every((p) => p.x < 900 && p.y < 900)).toBe(true);
  });

  test('"manual" with an active search arranges by name ascending, not by the stored direction', () => {
    const layout = buildArrangedGridLayout({
      folderIconAreas: [],
      folders: [],
      displayPlacements: PLACEMENTS,
      filesById: FILES_BY_ID,
      searchTrim: "",
      sourceFilter: "all",
      sortKey: "manual",
      // Would read Z→A if it leaked through.
      sortDir: "desc",
      containerWidth: CELL_W + 48,
    });
    expect(readingOrder(layout.filePlacements.map((p) => ({ ...p, id: p.fileId })))).toEqual([
      "f-big", // Alpha.md
      "f-small", // Delta.png
      "f-mid", // Echo.json
    ]);
  });
});

describe("buildDefaultGridLayout", () => {
  const canvasItem = (itemId: string, itemKind: "file" | "folder"): CanvasItem =>
    ({ id: `ci-${itemId}`, itemId, itemKind, x: 700, y: 700, w: CELL_W, h: CELL_H }) as CanvasItem;

  test("a pinned tile keeps its saved coordinates while loose tiles flow into the grid", () => {
    const layout = buildDefaultGridLayout({
      folderIconAreas: [area("d-1", "Brand", 700, 700), area("d-2", "Research")],
      folders: FOLDERS,
      displayPlacements: [place("f-big", { pinned: true, x: 640, y: 320, z: 5 }), place("f-mid"), place("f-small")],
      filesById: FILES_BY_ID,
      canvasItems: [canvasItem("d-1", "folder")],
      containerWidth: 1200,
    });

    const pinnedFolder = layout.folderAreas.find((a) => a.id === "d-1");
    expect({ x: pinnedFolder?.x, y: pinnedFolder?.y }).toEqual({ x: 700, y: 700 });

    const pinnedFile = layout.filePlacements.find((p) => p.fileId === "f-big");
    expect({ x: pinnedFile?.x, y: pinnedFile?.y, pinned: pinnedFile?.pinned }).toEqual({
      x: 640,
      y: 320,
      pinned: true,
    });
    // z survives the round trip; the grid only decides geometry.
    expect(pinnedFile?.z).toBe(5);

    const loose = layout.filePlacements.filter((p) => p.fileId !== "f-big");
    expect(loose.every((p) => p.pinned === false)).toBe(true);
    // Nothing loose lands on top of the pinned tile.
    expect(loose.some((p) => p.x === 640 && p.y === 320)).toBe(false);
  });

  test("nothing is dropped: every folder and file comes back exactly once", () => {
    const layout = buildDefaultGridLayout({
      folderIconAreas: AREAS,
      folders: FOLDERS,
      displayPlacements: PLACEMENTS,
      filesById: FILES_BY_ID,
      canvasItems: [],
      containerWidth: 1200,
    });
    expect(layout.folderAreas.map((a) => a.id).sort()).toEqual(["d-1", "d-2"]);
    expect(layout.filePlacements.map((p) => p.fileId).sort()).toEqual(["f-big", "f-mid", "f-small"]);
  });
});

describe("sort inputs the grid derives from a file", () => {
  test("fileContentKind buckets by previewable type, falling back to the mime type", () => {
    expect(fileContentKind({ kind: "generated_artifact", name: "out.html" } as ProjectFile)).toBe("generated");
    expect(fileContentKind({ kind: "link", name: "Figma Reference" } as ProjectFile)).toBe("link");
    expect(fileContentKind({ kind: "file", name: "a.png", mimeType: "image/png" } as ProjectFile)).toBe("image");
    expect(fileContentKind({ kind: "file", name: "a.bin", mimeType: "application/octet-stream" } as ProjectFile)).toBe(
      "application/octet-stream",
    );
  });

  test("toBytes accepts the API's stringified sizes and rejects anything unusable", () => {
    expect(toBytes("2048")).toBe(2048);
    expect(toBytes(2048)).toBe(2048);
    expect(toBytes(null)).toBeNull();
    expect(toBytes(undefined)).toBeNull();
    expect(toBytes("not a number")).toBeNull();
  });
});
