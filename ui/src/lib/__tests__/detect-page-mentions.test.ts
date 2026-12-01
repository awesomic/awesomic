import { describe, expect, it } from "bun:test";
import { ALL_PAGES, detectPageMentions, resolveRevisionTargetPages } from "../detect-page-mentions";

describe("detectPageMentions", () => {
  it("returns null on empty/invalid input", () => {
    expect(detectPageMentions("")).toBeNull();
    expect(detectPageMentions("")).toBeNull();
    // @ts-expect-error runtime safety
    expect(detectPageMentions(null)).toBeNull();
  });

  it("returns null when no page is mentioned", () => {
    expect(detectPageMentions("change the background color")).toBeNull();
    expect(detectPageMentions("make it darker")).toBeNull();
  });

  it("matches home / landing / main → index", () => {
    expect(detectPageMentions("update the home page hero")).toEqual(["index"]);
    expect(detectPageMentions("change landing page colors")).toEqual(["index"]);
    expect(detectPageMentions("on the main page, make the font bigger")).toEqual(["index"]);
    expect(detectPageMentions("homepage background should be white")).toEqual(["index"]);
  });

  it("matches about / about page / about us → about", () => {
    expect(detectPageMentions("fix the about page typo")).toEqual(["about"]);
    expect(detectPageMentions("About Us section needs more copy")).toEqual(["about"]);
    expect(detectPageMentions("on about, swap the image")).toEqual(["about"]);
  });

  it("matches contact variants → contact", () => {
    expect(detectPageMentions("contact page form is broken")).toEqual(["contact"]);
    expect(detectPageMentions("add a phone number to contact us")).toEqual(["contact"]);
    expect(detectPageMentions("add 'get in touch' CTA")).toEqual(["contact"]);
  });

  it("matches multiple pages in one prompt", () => {
    const result = detectPageMentions("make home and about pages both dark");
    expect(new Set(result as string[])).toEqual(new Set(["index", "about"]));
  });

  it("returns ALL_PAGES for universal phrasing", () => {
    expect(detectPageMentions("update all pages")).toBe(ALL_PAGES);
    expect(detectPageMentions("change the logo on every page")).toBe(ALL_PAGES);
    expect(detectPageMentions("refresh the whole site")).toBe(ALL_PAGES);
    expect(detectPageMentions("tweak each page's footer")).toBe(ALL_PAGES);
  });

  it("is case insensitive", () => {
    expect(detectPageMentions("HOME PAGE needs work")).toEqual(["index"]);
    expect(detectPageMentions("About Page hero")).toEqual(["about"]);
  });

  it("does not match bare words without context (no false positives)", () => {
    // "home" alone could mean many things — we only match with "page", "landing", "on the", etc.
    expect(detectPageMentions("bring me home")).toBeNull();
    expect(detectPageMentions("talk about the brand")).toBeNull();
    // "blog" alone doesn't match — needs "blog page" or "on the blog"
    expect(detectPageMentions("write a blog post")).toBeNull();
  });

  it("ALL_PAGES wins over specific mentions", () => {
    // If both appear, the universal marker takes priority.
    expect(detectPageMentions("update all pages including about")).toBe(ALL_PAGES);
  });
});

describe("resolveRevisionTargetPages", () => {
  const allPages = ["index", "about", "contact"] as const;

  it("prompt mention wins over selection", () => {
    const result = resolveRevisionTargetPages({
      prompt: "on the about page, change the background",
      selectedPageSlug: "index",
      availablePageSlugs: [...allPages],
    });
    expect(result).toEqual(["about"]);
  });

  it("prompt mention of multiple pages returns all mentioned", () => {
    const result = resolveRevisionTargetPages({
      prompt: "update home page and about page",
      selectedPageSlug: null,
      availablePageSlugs: [...allPages],
    });
    expect(new Set(result)).toEqual(new Set(["index", "about"]));
  });

  it("ALL_PAGES in prompt returns every available slug", () => {
    const result = resolveRevisionTargetPages({
      prompt: "update all pages",
      selectedPageSlug: "about",
      availablePageSlugs: [...allPages],
    });
    expect(result).toEqual([...allPages]);
  });

  it("selection is used when no prompt mention", () => {
    const result = resolveRevisionTargetPages({
      prompt: "make the background darker",
      selectedPageSlug: "contact",
      availablePageSlugs: [...allPages],
    });
    expect(result).toEqual(["contact"]);
  });

  it("falls through to all pages when no selection and no mention", () => {
    const result = resolveRevisionTargetPages({
      prompt: "make the background darker",
      selectedPageSlug: null,
      availablePageSlugs: [...allPages],
    });
    expect(result).toEqual([...allPages]);
  });

  it("filters out mentioned slugs that are not available in the site", () => {
    // User mentioned "pricing" but the site only has home/about/contact
    const result = resolveRevisionTargetPages({
      prompt: "fix the pricing page",
      selectedPageSlug: null,
      availablePageSlugs: [...allPages],
    });
    expect(result).toEqual([]);
  });

  it("ignores selection not in availablePageSlugs", () => {
    const result = resolveRevisionTargetPages({
      prompt: "fix it",
      selectedPageSlug: "pricing",
      availablePageSlugs: [...allPages],
    });
    // Selection is stale → falls through to all pages
    expect(result).toEqual([...allPages]);
  });
});
