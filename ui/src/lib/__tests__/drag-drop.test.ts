import { describe, expect, it } from "bun:test";
import { droppableFiles, isFileDrag, nextDragDepth } from "../drag-drop";

function file(name: string): File {
  return new File([new Uint8Array(8)], name, { type: "image/png" });
}

describe("isFileDrag", () => {
  it("is true only when the drag carries OS files", () => {
    expect(isFileDrag(["Files"])).toBe(true);
    expect(isFileDrag(["text/plain", "Files"])).toBe(true);
    expect(isFileDrag(["text/plain"])).toBe(false);
    expect(isFileDrag([])).toBe(false);
  });
});

describe("nextDragDepth", () => {
  it("increments on enter and decrements on leave, clamped at zero", () => {
    expect(nextDragDepth(0, "enter")).toBe(1);
    expect(nextDragDepth(1, "enter")).toBe(2);
    expect(nextDragDepth(2, "leave")).toBe(1);
    expect(nextDragDepth(1, "leave")).toBe(0);
    expect(nextDragDepth(0, "leave")).toBe(0); // never goes negative
  });

  it("stays active across nested enter/leave pairs until depth returns to zero", () => {
    // Simulate dragging over a child: enter, enter, leave -> still inside (depth 1).
    let depth = 0;
    depth = nextDragDepth(depth, "enter");
    depth = nextDragDepth(depth, "enter");
    depth = nextDragDepth(depth, "leave");
    expect(depth > 0).toBe(true);
    depth = nextDragDepth(depth, "leave");
    expect(depth).toBe(0); // overlay now hides
  });
});

describe("droppableFiles", () => {
  it("returns null when the input is disabled", () => {
    expect(droppableFiles({ disabled: true, types: ["Files"], files: [file("a.png")] })).toBeNull();
  });

  it("returns null when the drag is not a file drag", () => {
    expect(droppableFiles({ disabled: false, types: ["text/plain"], files: null })).toBeNull();
  });

  it("returns an empty array for a file drag with no files", () => {
    expect(droppableFiles({ disabled: false, types: ["Files"], files: [] })).toEqual([]);
    expect(droppableFiles({ disabled: false, types: ["Files"], files: null })).toEqual([]);
  });

  it("returns all dropped files for a valid file drag", () => {
    const files = droppableFiles({ disabled: false, types: ["Files"], files: [file("a.png"), file("b.png")] });
    expect(files?.map((f) => f.name)).toEqual(["a.png", "b.png"]);
  });
});
