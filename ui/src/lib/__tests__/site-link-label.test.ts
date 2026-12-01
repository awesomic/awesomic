import { describe, expect, test } from "bun:test";
import { siteLinkLabel } from "../site-link-label";

describe("siteLinkLabel", () => {
  test("drops the scheme so the domain and the action button fit one toast line", () => {
    expect(siteLinkLabel("https://generated-site.studio.example.test")).toBe("generated-site.studio.example.test");
  });

  test("drops a plain http scheme too", () => {
    expect(siteLinkLabel("http://generated-site.studio.example.test")).toBe("generated-site.studio.example.test");
  });

  test("trims the trailing slash a published root URL carries", () => {
    expect(siteLinkLabel("https://generated-site.studio.example.test/")).toBe("generated-site.studio.example.test");
  });

  test("keeps the path, which is what distinguishes two pages of one site", () => {
    expect(siteLinkLabel("https://site.studio.example.test/pricing")).toBe("site.studio.example.test/pricing");
  });

  test("strips the scheme only at the start, so a path that mentions one survives", () => {
    expect(siteLinkLabel("https://site.studio.example.test/go?to=https://example.com")).toBe(
      "site.studio.example.test/go?to=https://example.com",
    );
  });

  test("leaves a schemeless label unchanged", () => {
    expect(siteLinkLabel("site.studio.example.test")).toBe("site.studio.example.test");
  });
});
