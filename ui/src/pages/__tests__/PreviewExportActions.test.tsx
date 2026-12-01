import { describe, expect, test } from "bun:test";
import type { PreviewNavigation } from "@/lib/preview-navigation";
import { buildPresentationExportSourceKey, buildPreviewDownloads } from "../preview-export-source";

const slideNavigation: PreviewNavigation = {
  kind: "slide",
  bundleRoot: "deck",
  entries: [
    { path: "deck/slide-01/index.html", label: "Slide 1" },
    { path: "deck/slide-02/index.html", label: "Slide 2" },
  ],
  currentIndex: 0,
  total: 2,
  currentPath: "deck/slide-01/index.html",
  currentLabel: "Slide 1",
  previousPath: null,
  nextPath: "deck/slide-02/index.html",
};

describe("buildPresentationExportSourceKey", () => {
  test("keys the export state to the exact persisted slide source", () => {
    expect(buildPresentationExportSourceKey("session-1", slideNavigation, 7, 9)).toBe(
      ["session-1", "deck", "deck/slide-01/index.html", "deck/slide-02/index.html", "7", "9"].join("\n"),
    );
  });

  test("does not expose PowerPoint export outside a slide navigation", () => {
    expect(buildPresentationExportSourceKey(null, slideNavigation, 7, 9)).toBe("");
    expect(buildPresentationExportSourceKey("session-1", { ...slideNavigation, kind: "page" }, 7, 9)).toBe("");
  });
});

describe("buildPreviewDownloads", () => {
  const video = { path: "cover/cover-video.mp4", label: "Cover video" };

  test("offers the file on screen first, before the bundle's declared downloads", () => {
    expect(
      buildPreviewDownloads({ shownPath: "cover/cover-photo.png", viewingHistory: false, downloads: [video] }),
    ).toEqual([{ path: "cover/cover-photo.png" }, video]);
  });

  test("lists a shown file the bundle already declares once, first, with its label", () => {
    const photo = { path: "cover/cover-photo.png", label: "Cover photo" };
    expect(buildPreviewDownloads({ shownPath: photo.path, viewingHistory: false, downloads: [video, photo] })).toEqual([
      photo,
      video,
    ]);
  });

  test("keeps only the declared downloads for a page, nothing shown, or a past version", () => {
    expect(buildPreviewDownloads({ shownPath: "site/index.html", viewingHistory: false, downloads: [video] })).toEqual([
      video,
    ]);
    expect(buildPreviewDownloads({ shownPath: null, viewingHistory: false, downloads: [video] })).toEqual([video]);
    expect(
      buildPreviewDownloads({ shownPath: "cover/cover-photo.png", viewingHistory: true, downloads: [video] }),
    ).toEqual([video]);
  });
});
