import { describe, expect, test } from "bun:test";
import { getFontPreviewMeta, isFontFile, isStoredFontFile } from "../font-preview";

describe("font preview helpers", () => {
  test("detects uploaded font files by extension and MIME type", () => {
    expect(isFontFile({ kind: "file", name: "Cosmica-BoldItalic.woff2", mimeType: "font/woff2" })).toBe(true);
    expect(isFontFile({ kind: "file", name: "display.otf", mimeType: "application/octet-stream" })).toBe(true);
    expect(isFontFile({ kind: "link", name: "font.woff2", mimeType: "font/woff2" })).toBe(false);
  });

  test("requires stored bytes before rendering a font face", () => {
    expect(
      isStoredFontFile({
        kind: "file",
        name: "Cosmica-Regular.woff2",
        mimeType: "font/woff2",
        storagePath: "teams/t/projects/p/files/file-1/v1-Cosmica-Regular.woff2",
      }),
    ).toBe(true);
    expect(
      isStoredFontFile({ kind: "file", name: "Cosmica-Regular.woff2", mimeType: "font/woff2", storagePath: null }),
    ).toBe(false);
  });

  test("derives readable family, weight, and style from common font filenames", () => {
    expect(getFontPreviewMeta("Cosmica-ExtraBoldItalic.woff2")).toEqual({
      family: "Cosmica",
      face: "Extra Bold Italic",
      weight: 800,
      style: "italic",
    });
    expect(getFontPreviewMeta("Neue_Montreal_Book.woff")).toEqual({
      family: "Neue Montreal",
      face: "Book",
      weight: 350,
      style: "normal",
    });
  });
});
