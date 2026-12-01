/**
 * Tests for multi-page site brief helpers.
 */

import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PAGE_SLUG,
  isValidPageSlug,
  MAX_PAGES_PER_SITE,
  normalizePageSlug,
  validateSiteBrief,
} from "../index.ts";

describe("site-brief types", () => {
  test("DEFAULT_PAGE_SLUG is 'index' for backwards compatibility", () => {
    expect(DEFAULT_PAGE_SLUG).toBe("index");
  });

  test("MAX_PAGES_PER_SITE is a sensible cap", () => {
    expect(MAX_PAGES_PER_SITE).toBeGreaterThanOrEqual(6);
    expect(MAX_PAGES_PER_SITE).toBeLessThanOrEqual(24);
  });

  test("isValidPageSlug accepts any well-formed slug (no whitelist)", () => {
    expect(isValidPageSlug("index")).toBe(true);
    expect(isValidPageSlug("about")).toBe(true);
    expect(isValidPageSlug("donate")).toBe(true);
    expect(isValidPageSlug("volunteer")).toBe(true);
    expect(isValidPageSlug("case-studies")).toBe(true);
    expect(isValidPageSlug("v2")).toBe(true);
  });

  test("isValidPageSlug rejects malformed values", () => {
    expect(isValidPageSlug("")).toBe(false);
    expect(isValidPageSlug(null)).toBe(false);
    expect(isValidPageSlug(undefined)).toBe(false);
    expect(isValidPageSlug(123)).toBe(false);
    expect(isValidPageSlug("../evil")).toBe(false); // path traversal
    expect(isValidPageSlug("Has Space")).toBe(false);
    expect(isValidPageSlug("UPPER")).toBe(false);
    expect(isValidPageSlug("1starts-with-digit")).toBe(false);
    expect(isValidPageSlug("under_score")).toBe(false);
    expect(isValidPageSlug("x".repeat(33))).toBe(false); // too long
  });

  test("normalizePageSlug returns valid slugs unchanged", () => {
    expect(normalizePageSlug("about")).toBe("about");
    expect(normalizePageSlug("index")).toBe("index");
    expect(normalizePageSlug("donate")).toBe("donate");
  });

  test("normalizePageSlug falls back to 'index' for malformed values", () => {
    expect(normalizePageSlug("../evil")).toBe("index");
    expect(normalizePageSlug("")).toBe("index");
    expect(normalizePageSlug(null)).toBe("index");
    expect(normalizePageSlug(undefined)).toBe("index");
    expect(normalizePageSlug(42)).toBe("index");
  });
});

describe("validateSiteBrief", () => {
  const mkErr = (msg: string) => new Error(msg);

  test("returns undefined for null/undefined (no brief provided)", () => {
    expect(validateSiteBrief(undefined, mkErr)).toBeUndefined();
    expect(validateSiteBrief(null, mkErr)).toBeUndefined();
  });

  test("normalizes minimal multi-page input (slug + title)", () => {
    const out = validateSiteBrief(
      {
        pages: [
          { slug: "index", title: "Home" },
          { slug: "about", title: "About" },
        ],
      },
      mkErr,
    );
    expect(out?.pages).toHaveLength(2);
    expect(out?.pages?.[0]?.slug).toBe("index");
    expect(out?.pages?.[0]?.title).toBe("Home");
    expect(out?.pages?.[0]?.purpose).toBe("");
    expect(out?.pages?.[0]?.sections).toEqual([]);
    expect(out?.designConsistency).toBe("strict");
  });

  test("accepts arbitrary slugs (no hardcoded allowlist)", () => {
    const out = validateSiteBrief(
      {
        pages: [
          { slug: "index", title: "Home" },
          { slug: "donate", title: "Donate" },
          { slug: "volunteer", title: "Volunteer" },
          { slug: "our-impact", title: "Our Impact" },
        ],
      },
      mkErr,
    );
    expect(out?.pages?.map((p) => p.slug)).toEqual(["index", "donate", "volunteer", "our-impact"]);
  });

  test("defaults header nav to page order when navigation is omitted", () => {
    const out = validateSiteBrief(
      {
        pages: [
          { slug: "index", title: "Home" },
          { slug: "pricing", title: "Pricing" },
        ],
      },
      mkErr,
    );
    expect(out?.navigation.header).toEqual(["index", "pricing"]);
  });

  test("rejects empty pages array", () => {
    expect(() => validateSiteBrief({ pages: [] }, mkErr)).toThrow(/non-empty/);
  });

  test("rejects more than MAX_PAGES_PER_SITE pages", () => {
    const tooMany = Array.from({ length: MAX_PAGES_PER_SITE + 1 }, (_, i) => ({
      slug: `page-${i}`,
      title: `P${i}`,
    }));
    expect(() => validateSiteBrief({ pages: tooMany }, mkErr)).toThrow(/exceeds the maximum/);
  });

  test("rejects malformed slug (defense against unsafe filename/URL)", () => {
    expect(() => validateSiteBrief({ pages: [{ slug: "../evil", title: "Evil" }] }, mkErr)).toThrow(/slug must match/);
    expect(() => validateSiteBrief({ pages: [{ slug: "Has Space", title: "X" }] }, mkErr)).toThrow(/slug must match/);
    expect(() => validateSiteBrief({ pages: [{ slug: "", title: "X" }] }, mkErr)).toThrow(/slug must match/);
  });

  test("rejects duplicate slugs", () => {
    expect(() =>
      validateSiteBrief(
        {
          pages: [
            { slug: "index", title: "Home" },
            { slug: "index", title: "Dup" },
          ],
        },
        mkErr,
      ),
    ).toThrow(/duplicates/);
  });

  test("rejects non-object page entries", () => {
    expect(() => validateSiteBrief({ pages: ["index"] }, mkErr)).toThrow(/must be an object/);
  });

  test("filters malformed slugs from navigation.header without throwing", () => {
    const out = validateSiteBrief(
      {
        pages: [
          { slug: "index", title: "Home" },
          { slug: "about", title: "About" },
        ],
        navigation: { header: ["index", "../evil", "Has Space", "about"] },
      },
      mkErr,
    );
    expect(out?.navigation.header).toEqual(["index", "about"]);
  });
});
