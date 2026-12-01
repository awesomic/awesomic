import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { GalleryItem } from "../../../api/gallery";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { TrendCard } = await import("../explore-trend-card");

const item: GalleryItem = {
  id: "item-1",
  title: "Motion landing page",
  category: "landing-pages",
  thumbnailUrl: "/artifacts/gallery/item-1/thumbnail.png",
  accessType: "free",
  sortOrder: 1,
  remixable: true,
  createdAt: "2026-08-31T00:00:00Z",
};

function coverClasses(list: boolean): string[] {
  const { document } = parseHTML(
    renderToStaticMarkup(
      <MemoryRouter>
        <TrendCard item={item} list={list} />
      </MemoryRouter>,
    ),
  );
  const cover = document.querySelector("img")?.parentElement;
  return cover?.className.split(/\s+/) ?? [];
}

describe("Explore TrendCard cover", () => {
  test("frames the cover at 16:9, the ratio covers are uploaded at, so none is cropped at the sides", () => {
    for (const list of [false, true]) {
      const classes = coverClasses(list);
      expect(classes.filter((name) => name.includes("aspect-"))).toEqual(["aspect-video"]);
      // A fixed or capped height would override the ratio and crop the cover again.
      expect(classes.filter((name) => /^(?:min-|max-)?h-/.test(name))).toEqual([]);
    }
  });
});
