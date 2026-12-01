import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  DEFAULT_GALLERY_CATEGORY,
  listGalleryCategories,
  listGalleryCategoryOptions,
  planGalleryCategoryOrder,
  readGalleryCategory,
} from "./gallery-categories.ts";

describe("planGalleryCategoryOrder", () => {
  const active = ["landing-page", "emails", "apps", "videos"];

  test("puts the given slugs first and keeps the rest in their current order", () => {
    expect(planGalleryCategoryOrder(["videos", "emails"], active)).toEqual([
      "videos",
      "emails",
      "landing-page",
      "apps",
    ]);
    expect(planGalleryCategoryOrder([...active].reverse(), active)).toEqual([...active].reverse());
  });

  test("rejects an empty or non-list body, unknown or inactive slugs and duplicates", () => {
    const fieldOf = (raw: unknown) => {
      try {
        planGalleryCategoryOrder(raw, active);
        return null;
      } catch (err) {
        return (err as { fields?: Record<string, string> }).fields?.slugs;
      }
    };
    expect(fieldOf(undefined)).toBe("required");
    expect(fieldOf([])).toBe("required");
    expect(fieldOf("apps")).toBe("required");
    expect(fieldOf(["apps", 3])).toBe("unknown");
    expect(fieldOf(["retired-kind"])).toBe("unknown");
    expect(fieldOf(["apps", "apps"])).toBe("duplicate");
  });
});

function poolWithRows(rows: Array<Record<string, unknown>>, seen: string[]): PgPool {
  return {
    query: async (sql: string) => {
      seen.push(sql);
      return { rows };
    },
  } as unknown as PgPool;
}

describe("readGalleryCategory", () => {
  test("preserves a known raw token after trimming", () => {
    expect(readGalleryCategory("  editorial-sites  ", ["editorial-sites", "landing-page"])).toBe("editorial-sites");
  });

  test("keeps the legacy default when old clients omit category", () => {
    expect(readGalleryCategory(undefined, ["editorial-sites"])).toBe(DEFAULT_GALLERY_CATEGORY);
  });

  test("rejects a category the table does not list", () => {
    expect(() => readGalleryCategory("first-custom-kind", [])).toThrow("Choose an existing gallery category");
  });

  test("rejects blank and unknown explicit categories", () => {
    expect(() => readGalleryCategory("  ", ["landing-page"])).toThrow("Category is required");
    expect(() => readGalleryCategory("new-unapproved-kind", ["landing-page"])).toThrow(
      "Choose an existing gallery category",
    );
  });
});

describe("listGalleryCategories", () => {
  test("returns the active table rows in their stored order", async () => {
    const seen: string[] = [];
    await expect(
      listGalleryCategories(poolWithRows([{ slug: "landing-page" }, { slug: "emails" }, { slug: "videos" }], seen)),
    ).resolves.toEqual(["landing-page", "emails", "videos"]);
    expect(seen[0]).toContain("FROM gallery_categories");
    expect(seen[0]).toContain("is_active = TRUE");
    expect(seen[0]).toContain("ORDER BY position");
  });
});

describe("listGalleryCategoryOptions", () => {
  test("marks each active category by whether a public item is filed under it", async () => {
    const seen: string[] = [];
    const rows = [
      { slug: "landing-page", label: "Landing page", published: true },
      { slug: "videos", label: "Videos", published: false },
    ];
    await expect(listGalleryCategoryOptions(poolWithRows(rows, seen))).resolves.toEqual(rows);
    expect(seen[0]).toContain("c.is_active = TRUE");
    expect(seen[0]).toContain("gallery_items.category = c.slug");
    expect(seen[0]).toContain("gallery_items.is_published = TRUE");
    expect(seen[0]).toContain("gallery_items.status = 'approved'");
    expect(seen[0]).toContain("public_cover.source_publish_id = gallery_items.active_publish_id");
    expect(seen[0]).toContain(") AS published");
    expect(seen[0]).toContain("ORDER BY c.position");
  });
});
