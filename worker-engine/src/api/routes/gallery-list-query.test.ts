import { describe, expect, test } from "bun:test";
import {
  buildPublicGalleryFilter,
  DEFAULT_GALLERY_SORT,
  GALLERY_SEARCH_MAX_CHARS,
  gallerySortOrderBy,
  parseGalleryCount,
  parseGalleryPage,
  parseGallerySort,
  readPublicGalleryFilterInput,
} from "./gallery-list-query.ts";

describe("parseGallerySort / gallerySortOrderBy (public /trends ordering)", () => {
  test("defaults to newest when the param is missing or unknown", () => {
    expect(DEFAULT_GALLERY_SORT).toBe("newest");
    expect(parseGallerySort(null)).toBe("newest");
    expect(parseGallerySort("")).toBe("newest");
    expect(parseGallerySort("bogus")).toBe("newest");
  });

  test("accepts the three shared wire tokens", () => {
    expect(parseGallerySort("newest")).toBe("newest");
    expect(parseGallerySort("oldest")).toBe("oldest");
    expect(parseGallerySort("curated")).toBe("curated");
  });

  test("newest orders by created_at DESC so fresh approvals surface first", () => {
    expect(gallerySortOrderBy("newest")).toBe("gi.created_at DESC, gi.id DESC");
  });

  test("oldest and curated map to their fixed clauses", () => {
    expect(gallerySortOrderBy("oldest")).toBe("gi.created_at ASC, gi.id ASC");
    expect(gallerySortOrderBy("curated")).toBe(
      "(SELECT gc.position FROM gallery_categories gc WHERE gc.slug = gi.category) ASC NULLS LAST, gi.category ASC, gi.sort_order ASC, gi.created_at DESC, gi.id DESC",
    );
  });

  test("every clause ends in the unique gi.id tiebreaker for deterministic pagination", () => {
    for (const sort of ["newest", "oldest", "curated"] as const) {
      expect(gallerySortOrderBy(sort)).toMatch(/gi\.id (ASC|DESC)$/);
    }
  });
});

describe("buildPublicGalleryFilter (one match rule for list and count)", () => {
  test("no input adds no condition", () => {
    expect(buildPublicGalleryFilter("gi", {})).toEqual({ clause: "", values: [] });
    expect(buildPublicGalleryFilter("gi", { category: " ", q: "   ", tag: "" })).toEqual({ clause: "", values: [] });
  });

  test("numbers category, search and tag from $1 in a fixed order", () => {
    const filter = buildPublicGalleryFilter("gi", { category: "apps", q: " launch ", tag: " SaaS " });
    expect(filter.clause).toBe(
      " AND gi.category = $1" +
        " AND (gi.title ILIKE $2 OR gi.metadata->>'description' ILIKE $2 OR gi.tags::text ILIKE $2)" +
        " AND gi.tags ? $3",
    );
    expect(filter.values).toEqual(["apps", "%launch%", "saas"]);
  });

  test("a model filter matches the stored catalog id exactly, after the other filters", () => {
    const filter = buildPublicGalleryFilter("gi", { tag: "saas", model: " claude-code " });
    expect(filter.clause).toBe(" AND gi.tags ? $1 AND gi.models ? $2");
    expect(filter.values).toEqual(["saas", "claude-code"]);
    // An unknown id stays a condition (empty list); it never falls back to an unfiltered list.
    expect(buildPublicGalleryFilter("gi", { model: "not-a-model" })).toEqual({
      clause: " AND gi.models ? $1",
      values: ["not-a-model"],
    });
    expect(buildPublicGalleryFilter("gi", { model: "  " })).toEqual({ clause: "", values: [] });
  });

  test("escapes LIKE syntax so 50%_off matches literally", () => {
    expect(buildPublicGalleryFilter("gi", { q: "50%_off" }).values).toEqual(["%50\\%\\_off%"]);
    expect(buildPublicGalleryFilter("gi", { q: "a\\b" }).values).toEqual(["%a\\\\b%"]);
  });

  test("caps search text at 100 characters", () => {
    const [pattern] = buildPublicGalleryFilter("gi", { q: "x".repeat(250) }).values;
    expect(pattern).toBe(`%${"x".repeat(GALLERY_SEARCH_MAX_CHARS)}%`);
  });

  test("never searches creator names", () => {
    const { clause } = buildPublicGalleryFilter("gi", { q: "maker" });
    expect(clause).not.toMatch(/name|submitted_by|users/);
  });

  test("uses the caller's alias and refuses an unsafe one", () => {
    expect(buildPublicGalleryFilter("items", { tag: "saas" }).clause).toBe(" AND items.tags ? $1");
    expect(() => buildPublicGalleryFilter("gi; DROP TABLE x", { tag: "saas" })).toThrow("invalid SQL alias");
  });
});

describe("readPublicGalleryFilterInput", () => {
  test("reads category, q, tag and model from the query string", () => {
    expect(readPublicGalleryFilterInput(new URLSearchParams("category=apps&q=hi&tag=saas&model=codex&x=1"))).toEqual({
      category: "apps",
      q: "hi",
      tag: "saas",
      model: "codex",
    });
  });
});

describe("parseGalleryPage", () => {
  const page = (query: string) => parseGalleryPage(new URLSearchParams(query));

  test("defaults to 50 from offset 0", () => {
    expect(page("")).toEqual({ limit: 50, offset: 0 });
    expect(page("limit=&offset=abc")).toEqual({ limit: 50, offset: 0 });
  });

  test("clamps limit to 1..100 and truncates fractions", () => {
    expect(page("limit=0").limit).toBe(1);
    expect(page("limit=-5").limit).toBe(1);
    expect(page("limit=500").limit).toBe(100);
    expect(page("limit=12.9").limit).toBe(12);
  });

  test("clamps a negative offset to 0 instead of reaching SQL", () => {
    expect(page("offset=-1").offset).toBe(0);
    expect(page("offset=48.7").offset).toBe(48);
  });
});

describe("parseGalleryCount", () => {
  test("defaults when missing or non-numeric and clamps to 1..max", () => {
    expect(parseGalleryCount(null, 6, 24)).toBe(6);
    expect(parseGalleryCount("abc", 6, 24)).toBe(6);
    expect(parseGalleryCount("0", 6, 24)).toBe(1);
    expect(parseGalleryCount("99", 6, 24)).toBe(24);
    expect(parseGalleryCount("3.8", 6, 24)).toBe(3);
  });
});
