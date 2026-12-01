import { describe, expect, test } from "bun:test";
import type { ArtifactPreview } from "@/api/artifact-discovery";
import { resolvePhoneDeckPreview } from "../mobile-deck";
import { resolvePreviewSlideDeck } from "../preview-navigation";

const options = { authoritativeBundleRoot: undefined, slidePathAuthority: "artifact-discovery" } as const;

const mixedBundle: ArtifactPreview[] = [
  { path: "index.html", kind: "page", label: "Home" },
  { path: "slides/slide-01/index.html", kind: "slide", label: "Slide 01", slideIndex: 1 },
  { path: "slides/slide-02/index.html", kind: "slide", label: "Slide 02", slideIndex: 2 },
];

function phoneDeck(selectedPath: string | null, overrides: { isPhoneSurface?: boolean; isHtmlPreview?: boolean } = {}) {
  return resolvePhoneDeckPreview({
    isPhoneSurface: overrides.isPhoneSurface ?? true,
    isHtmlPreview: overrides.isHtmlPreview ?? true,
    deck: resolvePreviewSlideDeck(mixedBundle, selectedPath, options),
    selectedPath,
  });
}

describe("resolvePhoneDeckPreview", () => {
  test("a slide selected on a phone is a phone deck on the 16:9 artboard", () => {
    const result = phoneDeck("slides/slide-02/index.html");
    expect(result.isPhoneDeck).toBe(true);
    expect(result.slideArtboard).toEqual({ width: 1280, height: 720 });
    expect(result.deckEntries.map((entry) => entry.path)).toEqual([
      "slides/slide-01/index.html",
      "slides/slide-02/index.html",
    ]);
  });

  test("a non-slide page selected in a mixed bundle keeps normal geometry", () => {
    expect(resolvePreviewSlideDeck(mixedBundle, "index.html", options)).not.toBeNull();
    const result = phoneDeck("index.html");
    expect(result.isPhoneDeck).toBe(false);
    expect(result.slideArtboard).toBeNull();
    expect(result.deckEntries).toEqual([]);
  });

  test("no selection, desktop, or a non-HTML preview is never a phone deck", () => {
    expect(phoneDeck(null).isPhoneDeck).toBe(false);
    expect(phoneDeck("slides/slide-01/index.html", { isPhoneSurface: false })).toEqual({
      isPhoneDeck: false,
      slideArtboard: null,
      deckEntries: [],
    });
    expect(phoneDeck("slides/slide-01/index.html", { isHtmlPreview: false }).isPhoneDeck).toBe(false);
  });
});
