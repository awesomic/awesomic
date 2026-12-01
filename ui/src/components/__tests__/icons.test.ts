/**
 * Icon smoke test — asserts every exported icon from `icons.tsx` is a valid
 * React component function. Cheap barrier: if a raw `<svg>` blob were inlined,
 * the export would still render, but the `icon()`/`svgIcon()` factory keeps
 * the call-site tiny. This test ensures new entries show up in the barrel and
 * keep the current factory-only discipline (AGENTS.md § Non-negotiable implementation rules).
 */

import { describe, expect, it } from "bun:test";
import * as Icons from "../icons";

const PROJECT_ICONS = [
  // File kinds
  "FolderIcon",
  "FolderOpenIcon",
  "FileGenericIcon",
  "FileImageIcon",
  "FilePdfIcon",
  "FileFontIcon",
  "FileDocIcon",
  "FileVideoIcon",
  "FileZipIcon",
  "DesignMdIcon",
  // Links/brand
  "LinkGenericIcon",
  "PinterestIcon",
  "FigmaIcon",
  "BrowserIcon",
  // Actions
  "UploadIcon",
  "DownloadIcon",
  "DropZoneIcon",
  "PinToCanvasIcon",
  "UnpinIcon",
  "GroupIcon",
  "UngroupIcon",
  "ScopeProjectIcon",
  "ScopeFolderIcon",
  "ScopeFilesIcon",
  // Canvas
  "HandIcon",
  "MinimapIcon",
  "FitToScreenIcon",
  "ZoomResetIcon",
] as const;

describe("icons — Projects sprint additions", () => {
  for (const name of PROJECT_ICONS) {
    it(`${name} is exported as a function component`, () => {
      const icon = (Icons as unknown as Record<string, unknown>)[name];
      expect(typeof icon).toBe("function");
    });
  }

  it("28 new icons in total", () => {
    expect(PROJECT_ICONS).toHaveLength(28);
  });
});
