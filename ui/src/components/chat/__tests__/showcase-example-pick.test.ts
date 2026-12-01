import { describe, expect, test } from "bun:test";
import type { GalleryItem } from "@/api/gallery";
import { pickShowcaseExample } from "../ShowcaseExampleRow";

const POSTER = "/trends/91919191-0000-4000-8000-000000000001/uploads/aaaaaaaa-0000-4000-8000-000000000001.png";

function item(id: string, fields: Partial<GalleryItem>): GalleryItem {
  return { id, title: id, category: "landing-page", thumbnailUrl: null, remixable: false, ...fields } as GalleryItem;
}

describe("showcase example pick", () => {
  test("the first item that can be remixed and has a poster wins, in gallery order", () => {
    const picked = pickShowcaseExample([
      item("not-remixable", { thumbnailUrl: POSTER }),
      item("no-poster", { remixable: true }),
      item("first-good", { remixable: true, thumbnailUrl: POSTER }),
      item("second-good", { remixable: true, thumbnailUrl: POSTER }),
    ]);
    expect(picked?.id).toBe("first-good");
  });

  test("a category with nothing remixable shows nothing", () => {
    expect(pickShowcaseExample([item("a", { thumbnailUrl: POSTER }), item("b", { remixable: true })])).toBeNull();
    expect(pickShowcaseExample([])).toBeNull();
  });
});
