import { describe, expect, test } from "bun:test";
import {
  assertSiteConfigPagesPublished,
  isExtensionlessSitePath,
  parseSiteConfig,
  parseSiteConfigFile,
  readStoredSiteConfig,
  SITE_CONFIG_FILE,
  SITE_CONFIG_INVALID_CODE,
  SITE_CONFIG_MAX_BYTES,
  siteConfigPageCandidates,
} from "../site-config.ts";

function invalidCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("somic.site.json parsing", () => {
  test("the file name is the published wire contract", () => {
    expect(SITE_CONFIG_FILE).toBe("somic.site.json");
  });

  test("accepts every implemented key", () => {
    expect(
      parseSiteConfigFile(
        JSON.stringify({ not_found_page: "/404.html", spa_fallback: "/index.html", folder_index: "serve" }),
      ),
    ).toEqual({ not_found_page: "/404.html", spa_fallback: "/index.html", folder_index: "serve" });
    expect(parseSiteConfigFile("{}")).toEqual({});
  });

  test("rejects invalid JSON, non-objects, and unknown keys so a typo never publishes silently", () => {
    for (const text of ["{", "[]", "null", '"x"', '{"not_found":"/404.html"}']) {
      expect(invalidCode(() => parseSiteConfigFile(text))).toBe(SITE_CONFIG_INVALID_CODE);
    }
  });

  test("folder_index admits only redirect and serve", () => {
    expect(parseSiteConfig({ folder_index: "redirect" })).toEqual({ folder_index: "redirect" });
    for (const value of ["never", "", true, null]) {
      expect(invalidCode(() => parseSiteConfig({ folder_index: value }))).toBe(SITE_CONFIG_INVALID_CODE);
    }
  });

  test("page keys must be site paths to an .html file", () => {
    for (const value of ["404.html", "/404", "/a/../404.html", "//404.html", "/.hidden/404.html", "/a\\b.html", 7]) {
      expect(invalidCode(() => parseSiteConfig({ not_found_page: value }))).toBe(SITE_CONFIG_INVALID_CODE);
      expect(invalidCode(() => parseSiteConfig({ spa_fallback: value }))).toBe(SITE_CONFIG_INVALID_CODE);
    }
    expect(parseSiteConfig({ not_found_page: "/errors/404.html" })).toEqual({ not_found_page: "/errors/404.html" });
  });

  test("rejects an oversized file before parsing it", () => {
    const text = JSON.stringify({ not_found_page: `/${"a".repeat(SITE_CONFIG_MAX_BYTES)}.html` });
    expect(invalidCode(() => parseSiteConfigFile(text))).toBe(SITE_CONFIG_INVALID_CODE);
  });

  test("a page key must name a file the folder actually publishes", () => {
    const published = new Set(["/index.html", "/404.html"]);
    expect(() =>
      assertSiteConfigPagesPublished({ not_found_page: "/404.html", spa_fallback: "/index.html" }, published),
    ).not.toThrow();
    expect(invalidCode(() => assertSiteConfigPagesPublished({ not_found_page: "/missing.html" }, published))).toBe(
      SITE_CONFIG_INVALID_CODE,
    );
  });
});

describe("serving helpers", () => {
  test("a stored config is read back, and anything unreadable means no config", () => {
    expect(readStoredSiteConfig({ folder_index: "serve" }, "p1")).toEqual({ folder_index: "serve" });
    expect(readStoredSiteConfig(null, null)).toBeNull();
    expect(readStoredSiteConfig({ folder_index: "maybe" }, "p1")).toBeNull();
  });

  test("a folder's index page is looked up at its folder address and its own path", () => {
    expect(siteConfigPageCandidates("/index.html")).toEqual(["/", "/index.html"]);
    expect(siteConfigPageCandidates("/app/index.html")).toEqual(["/app", "/app/index.html"]);
    expect(siteConfigPageCandidates("/404.html")).toEqual(["/404.html"]);
  });

  test("only a last segment without a dot is an app route", () => {
    expect(isExtensionlessSitePath("/dashboard/settings")).toBe(true);
    expect(isExtensionlessSitePath("/")).toBe(false);
    expect(isExtensionlessSitePath("/missing.png")).toBe(false);
    expect(isExtensionlessSitePath("/v2.0/page")).toBe(true);
  });
});
