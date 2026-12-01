import { describe, expect, test } from "bun:test";
import { sitePageUrl } from "../site-link-label";

describe("sitePageUrl", () => {
  test("points at the published page, not the site root", () => {
    expect(sitePageUrl("https://generated-site-f56aa586.example.test", "/link-in-bio")).toBe(
      "https://generated-site-f56aa586.example.test/link-in-bio",
    );
  });

  test("keeps the site root for the homepage", () => {
    expect(sitePageUrl("https://generated-site-f56aa586.example.test", "/")).toBe(
      "https://generated-site-f56aa586.example.test/",
    );
  });

  test("keeps a custom domain", () => {
    expect(sitePageUrl("https://www.hayflick.com", "/team/join")).toBe("https://www.hayflick.com/team/join");
  });

  test("encodes a path the user typed with spaces", () => {
    expect(sitePageUrl("https://site.example.test", "/link in bio")).toBe("https://site.example.test/link%20in%20bio");
  });

  test("encodes a percent sign so the site, which decodes the request path once, finds the page", () => {
    // The page path is stored decoded; `/100%` must travel as `/100%25`, and a literal
    // `/a%20b` must not collapse onto the `/a b` page.
    expect(sitePageUrl("https://site.example.test", "/100%")).toBe("https://site.example.test/100%25");
    expect(sitePageUrl("https://site.example.test", "/a%20b")).toBe("https://site.example.test/a%2520b");
  });

  test("keeps `?` and `#` inside the page path", () => {
    expect(sitePageUrl("https://site.example.test", "/faq?#")).toBe("https://site.example.test/faq%3F%23");
  });

  test("encodes a non-ASCII page path", () => {
    expect(sitePageUrl("https://site.example.test", "/кафе")).toBe(
      "https://site.example.test/%D0%BA%D0%B0%D1%84%D0%B5",
    );
  });

  test("never lets a path move the link to another host", () => {
    expect(new URL(sitePageUrl("https://site.example.test", "//evil.example/x")).host).toBe("site.example.test");
  });
});
