import { describe, expect, test } from "bun:test";
import {
  resolveProjectCanvasHighlightedFileId,
  shouldHydrateFileQueryIntoInspector,
  shouldMirrorActiveTaskFileToSelectedFile,
} from "../project-preview-selection";

describe("project preview selection sync", () => {
  test("does not mirror the active task file into list view", () => {
    expect(shouldMirrorActiveTaskFileToSelectedFile("list")).toBe(false);
  });

  test("does not carry file modal selection through artifact preview", () => {
    expect(shouldMirrorActiveTaskFileToSelectedFile("artifact")).toBe(false);
  });

  test("does not auto-open the canvas inspector from the active generated task", () => {
    expect(shouldMirrorActiveTaskFileToSelectedFile("canvas")).toBe(false);
  });

  test("hydrates file query params into the list preview only", () => {
    expect(shouldHydrateFileQueryIntoInspector("list")).toBe(true);
    expect(shouldHydrateFileQueryIntoInspector("canvas")).toBe(false);
    expect(shouldHydrateFileQueryIntoInspector("artifact")).toBe(false);
  });

  test("highlights the active generated file on canvas without selecting it", () => {
    expect(
      resolveProjectCanvasHighlightedFileId({
        viewMode: "canvas",
        inspectedFileId: null,
        activeTaskFileId: "file-active",
      }),
    ).toBe("file-active");
  });

  test("explicit file inspection wins over active-task canvas highlight", () => {
    expect(
      resolveProjectCanvasHighlightedFileId({
        viewMode: "canvas",
        inspectedFileId: "file-open",
        activeTaskFileId: "file-active",
      }),
    ).toBe("file-open");
  });

  test("non-canvas modes do not expose a canvas highlight", () => {
    expect(
      resolveProjectCanvasHighlightedFileId({
        viewMode: "artifact",
        inspectedFileId: null,
        activeTaskFileId: "file-active",
      }),
    ).toBeNull();
  });
});
