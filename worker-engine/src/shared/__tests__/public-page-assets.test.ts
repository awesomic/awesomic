import { describe, expect, test } from "bun:test";
import { extractLocalAssetRefs } from "../html-asset-refs.ts";
import { isPublicIndexAssetPath } from "../public-page-assets.ts";

/**
 * Parity between the two lists that must agree. `html-asset-refs.ts` decides
 * what a page *requires* as a local media asset (`MEDIA_EXT_RE`); this module
 * decides what a shared page may *serve* beside it. If a type is required but
 * not serveable, the asset 404s on the published/shared page even though the
 * agent created it and referenced it correctly.
 */

// One file per media extension `MEDIA_EXT_RE` in html-asset-refs.ts recognises.
// Keep this in step with that regex; the parity test below is what catches drift.
const MEDIA_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "avif",
  "gif",
  "bmp",
  "ico",
  "svg",
  "mp4",
  "webm",
  "mov",
  "m4v",
  "ogv",
  "mp3",
  "wav",
  "m4a",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
] as const;

describe("public page asset allowlist", () => {
  test("every media type the extractor requires is publicly serveable", () => {
    const html = MEDIA_EXTENSIONS.map((ext) => `<img src="media/asset.${ext}">`).join("\n");
    const required = extractLocalAssetRefs(html);
    // Sanity: the extractor really does treat each one as a required local asset.
    expect(required).toHaveLength(MEDIA_EXTENSIONS.length);
    const notServeable = required.filter((ref) => !isPublicIndexAssetPath(ref));
    expect(notServeable).toEqual([]);
  });

  test("the previously dropped media types are now serveable", () => {
    expect(isPublicIndexAssetPath("photo.bmp")).toBe(true);
    expect(isPublicIndexAssetPath("clip.m4v")).toBe(true);
    expect(isPublicIndexAssetPath("movie.ogv")).toBe(true);
  });

  test("a web app manifest a page links is serveable", () => {
    expect(isPublicIndexAssetPath("ember-pump.webmanifest")).toBe(true);
    expect(isPublicIndexAssetPath("icons/site.WEBMANIFEST")).toBe(true);
  });

  test("non-media files stay private", () => {
    for (const path of ["data.json", "notes.md", "secret.env", "script.ts", "design.psd"]) {
      expect(isPublicIndexAssetPath(path)).toBe(false);
    }
  });
});
