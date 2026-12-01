import { describe, expect, test } from "bun:test";
import type { GalleryItem } from "../../api/gallery";
import {
  DEFAULT_TRENDS_CATEGORY,
  filterTrendItems,
  formatTrendCategoryLabel,
  resolveTemplatePrompt,
  trendCategoryLabel,
} from "../trends-discovery";

const item = (id: string, category: string): GalleryItem => ({
  id,
  title: id,
  category,
  thumbnailUrl: null,
  accessType: "free",
  sortOrder: 0,
  createdAt: "2026-08-10T00:00:00.000Z",
});

describe("trends discovery", () => {
  test("keeps the submission default aligned with the gallery wire contract", () => {
    expect(DEFAULT_TRENDS_CATEGORY).toBe("landing-page");
  });

  test("labels a category from the taxonomy, then a category block, then its slug", () => {
    const options = [{ slug: "apps", label: "Web apps", published: true }];
    const blocks = [
      { slug: "apps", label: "Ignored" },
      { slug: "social-media", label: "Social Media" },
    ];
    expect(trendCategoryLabel("apps", options, blocks)).toBe("Web apps");
    expect(trendCategoryLabel("social-media", options, blocks)).toBe("Social Media");
    expect(trendCategoryLabel("pitch-decks", options)).toBe("Pitch decks");
  });

  test("formats category slugs as sentence-case labels", () => {
    expect(formatTrendCategoryLabel("landing-page")).toBe("Landing page");
    expect(formatTrendCategoryLabel("  SOCIAL_media  ")).toBe("Social media");
    expect(formatTrendCategoryLabel("Pitch decks")).toBe("Pitch decks");
    expect(formatTrendCategoryLabel("  ")).toBe("");
  });

  test("filters the selected category and caps the discovery grid", () => {
    const items = [item("one", "Landing pages"), item("two", "Pitch decks"), item("three", "Landing pages")];
    expect(filterTrendItems(items, "Landing pages", 1).map((entry) => entry.id)).toEqual(["one"]);
    expect(filterTrendItems(items, "all", 2).map((entry) => entry.id)).toEqual(["one", "two"]);
  });

  test("resolves a reusable prompt only from gallery prompt copy", () => {
    expect(resolveTemplatePrompt({ ...item("launch", "Landing pages"), prompt: "  Build this launch page  " })).toBe(
      "Build this launch page",
    );
    expect(resolveTemplatePrompt({ ...item("  Editorial deck  ", "Pitch decks"), prompt: "   " })).toBe("");
    expect(resolveTemplatePrompt({ ...item("  Logo study  ", "Logos"), prompt: null })).toBe("");
  });
});
