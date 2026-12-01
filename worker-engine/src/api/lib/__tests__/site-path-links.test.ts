import { describe, expect, test } from "bun:test";
import { VERCEL_APP_BASE_DOMAIN } from "../site-domain-helpers.ts";
import { parseSitePathRequest, siteHostUrl, sitePathLinksOrigin } from "../site-path-links.ts";

const LAUNCH = `launch.${VERCEL_APP_BASE_DOMAIN}`;

const PATH_ENV = { PUBLIC_APP_URL: "https://studio.example.test/" };

describe("sitePathLinksOrigin", () => {
  test("uses path links only for an app origin without the Site wildcard", () => {
    expect(sitePathLinksOrigin(PATH_ENV)).toBe("https://studio.example.test");
    expect(sitePathLinksOrigin({})).toBeNull();
    expect(sitePathLinksOrigin({ PUBLIC_APP_URL: "not a url" })).toBeNull();
    for (const appUrl of [
      "http://studio.local.awe:5173",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
    ]) {
      expect(sitePathLinksOrigin({ PUBLIC_APP_URL: appUrl })).toBeNull();
    }
  });

  test("a configured SITE_ROOT_DOMAIN keeps subdomain links", () => {
    expect(sitePathLinksOrigin({ ...PATH_ENV, SITE_ROOT_DOMAIN: VERCEL_APP_BASE_DOMAIN })).toBeNull();
    expect(sitePathLinksOrigin({ ...PATH_ENV, SITE_ROOT_DOMAIN: " " })).toBe("https://studio.example.test");
  });
});

describe("siteHostUrl", () => {
  test("keeps https://<hostname> links in subdomain mode", () => {
    expect(siteHostUrl(LAUNCH, "/", {})).toBe(`https://${LAUNCH}`);
    expect(siteHostUrl(LAUNCH, "/about", {})).toBe(`https://${LAUNCH}/about`);
  });

  test("moves a free link onto the app host path in path mode", () => {
    expect(siteHostUrl(LAUNCH, "/", PATH_ENV)).toBe("https://studio.example.test/s/launch/");
    expect(siteHostUrl(LAUNCH, "/about", PATH_ENV)).toBe("https://studio.example.test/s/launch/about");
  });

  test("custom domains keep their own host in path mode", () => {
    expect(siteHostUrl("www.client.com", "/", PATH_ENV)).toBe("https://www.client.com");
  });
});

describe("parseSitePathRequest", () => {
  test("splits the slug and the in-site path", () => {
    const plain = { slug: "launch", siteBasePath: "/s/launch", capability: null, basePath: "/s/launch" };
    expect(parseSitePathRequest("/s/launch/about/", PATH_ENV)).toEqual({ ...plain, sitePath: "/about/" });
    expect(parseSitePathRequest("/s/launch", PATH_ENV)).toEqual({ ...plain, sitePath: "" });
  });

  test("splits a members-only capability segment off the in-site path", () => {
    const capability = "A".repeat(32);
    const withCapability = {
      slug: "launch",
      siteBasePath: "/s/launch",
      capability,
      basePath: `/s/launch/~${capability}`,
    };
    expect(parseSitePathRequest(`/s/launch/~${capability}/a/b.css`, PATH_ENV)).toEqual({
      ...withCapability,
      sitePath: "/a/b.css",
    });
    expect(parseSitePathRequest(`/s/launch/~${capability}`, PATH_ENV)).toEqual({ ...withCapability, sitePath: "" });
    expect(parseSitePathRequest("/s/launch/~short/", PATH_ENV)).toBeNull();
    expect(parseSitePathRequest(`/s/launch/~${"A".repeat(31)}.x/`, PATH_ENV)).toBeNull();
  });

  test("is off in subdomain mode and rejects invalid or reserved slugs", () => {
    expect(parseSitePathRequest("/s/launch/", {})).toBeNull();
    expect(parseSitePathRequest("/projects/x", PATH_ENV)).toBeNull();
    expect(parseSitePathRequest("/s/", PATH_ENV)).toBeNull();
    expect(parseSitePathRequest("/s/Launch/", PATH_ENV)).toBeNull();
    expect(parseSitePathRequest("/s/a.b/", PATH_ENV)).toBeNull();
    expect(parseSitePathRequest("/s/api/", PATH_ENV)).toBeNull();
  });
});
