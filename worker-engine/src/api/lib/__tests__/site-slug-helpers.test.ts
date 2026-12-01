import { describe, expect, test } from "bun:test";
import {
  isReservedSiteSlug,
  resolveSiteSlugCollision,
  slugifySiteName,
  validateSiteSlug,
} from "../site-slug-helpers.ts";

describe("site slug helpers", () => {
  test("slugifySiteName produces a validateable site slug", () => {
    const slug = slugifySiteName("  ACME Launch Page!!!  ");

    expect(slug).toBe("acme-launch-page");
    expect(validateSiteSlug(slug)).toBe(slug);
  });

  test("slugifySiteName rejects names without letters or numbers", () => {
    expect(() => slugifySiteName(" -- !!! ")).toThrow(/letter or number/);
  });

  test("slugifySiteName does not leave a trailing hyphen when the 48-char cut lands on a word boundary", () => {
    // 47 letters then a space: slugifying gives "aaa…a-b" (49 chars); slicing to
    // 48 used to stop on the hyphen, so validateSiteSlug rejected a name the
    // user typed entirely in letters and spaces.
    const name = `${"a".repeat(47)} b`;
    const slug = slugifySiteName(name);
    expect(slug).toBe("a".repeat(47));
    expect(slug.endsWith("-")).toBe(false);
    expect(validateSiteSlug(slug)).toBe(slug);
  });

  test("validateSiteSlug accepts the supported public slug shape", () => {
    expect(validateSiteSlug("launch-2026")).toBe("launch-2026");
    expect(validateSiteSlug("Launch-2026")).toBe("launch-2026");
  });

  test("validateSiteSlug rejects unsafe or reserved slugs", () => {
    expect(() => validateSiteSlug("-launch")).toThrow(/lowercase letters/);
    expect(() => validateSiteSlug("launch--page")).toThrow(/repeated hyphens/);
    expect(() => validateSiteSlug("api")).toThrow(/reserved/);
    expect(() => validateSiteSlug("billing")).toThrow(/reserved/);
    expect(isReservedSiteSlug("WWW")).toBe(true);
    expect(isReservedSiteSlug("BILLING")).toBe(true);
  });

  test("validateSiteSlug allows 'try' — it's an ordinary tenant slug, not reserved", () => {
    expect(validateSiteSlug("try")).toBe("try");
    expect(isReservedSiteSlug("TRY")).toBe(false);
  });

  test("resolveSiteSlugCollision allocates a deterministic available suffix", () => {
    expect(resolveSiteSlugCollision("launch", ["home", "about"])).toBe("launch");
    expect(resolveSiteSlugCollision("launch", ["launch", "launch-2", "launch-3"])).toBe("launch-4");
  });

  test("resolveSiteSlugCollision trims long stems before adding suffix", () => {
    const base = "a".repeat(48);
    const resolved = resolveSiteSlugCollision(base, [base]);

    expect(resolved).toHaveLength(48);
    expect(resolved.endsWith("-2")).toBe(true);
  });
});
