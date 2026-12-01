import { describe, expect, it } from "bun:test";
import { type FileViewport, selectViewportPlacements } from "../file-viewport";

const viewport: FileViewport = { x: 100, y: 200, width: 400, height: 300 };

function placement(fileId: string, x: number, y: number, w = 120, h = 116) {
  return { fileId, x, y, w, h, z: 0, pinned: false };
}

describe("selectViewportPlacements", () => {
  it("keeps intersecting tiles and excludes tiles outside the viewport", () => {
    const placements = [
      placement("inside", 120, 220),
      placement("partial", 480, 480),
      placement("above", 120, 50),
      placement("below", 120, 501),
    ];

    expect(selectViewportPlacements(placements, viewport).map((item) => item.fileId)).toEqual(["inside", "partial"]);
  });

  it("uses overscan to mount tiles shortly before they scroll into view", () => {
    const placements = [placement("near", 120, 550), placement("far", 120, 900)];

    expect(selectViewportPlacements(placements, viewport, { overscan: 100 }).map((item) => item.fileId)).toEqual([
      "near",
    ]);
  });

  it("always includes forced interaction targets outside the viewport", () => {
    const placements = [placement("visible", 120, 220), placement("selected", -500, -500)];

    expect(
      selectViewportPlacements(placements, viewport, { forcedFileIds: new Set(["selected"]) }).map(
        (item) => item.fileId,
      ),
    ).toEqual(["visible", "selected"]);
  });

  it("returns a spatially ordered initial batch before the viewport is measured", () => {
    const placements = [placement("bottom", 0, 500), placement("right", 200, 0), placement("left", 0, 0)];

    expect(selectViewportPlacements(placements, null, { initialCount: 2 }).map((item) => item.fileId)).toEqual([
      "left",
      "right",
    ]);
  });

  it("handles empty input and invalid viewport dimensions", () => {
    expect(selectViewportPlacements([], viewport)).toEqual([]);
    expect(selectViewportPlacements([placement("a", 0, 0)], { ...viewport, width: 0 })).toEqual([]);
  });
});
