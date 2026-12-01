import { describe, expect, test } from "bun:test";
import {
  hostnameFromSiteSlug,
  INDEXABLE_SITE_ROBOTS_HEADER_VALUE,
  isReservedPublicHostname,
  parsePublicSiteHost,
  parseStudioHost,
  parseVercelAppHost,
  siteRobotsHeaderValue,
  validateCustomHostname,
} from "../site-domain-helpers.ts";

describe("site domain helpers", () => {

  // The counterweight to the case above, and the reason it names one host
  // instead of widening a rule: reserving the app's own "dev-studio" host must not
  // reserve the "dev" free-subdomain slug, or any other tenant slug, under the
  // public base domain. Prod incident 2026-07-02 is what over-reserving costs —
  // "try" became reserved and 404'd a live tenant's landing page.
  test("still routes ordinary tenant slugs under the public base domain", () => {
    for (const slug of ["dev", "dev-studio", "studio-dev", "launch"]) {
      const host = hostnameFromSiteSlug(slug);
      expect(isReservedPublicHostname(host)).toBe(false);
      expect(parseVercelAppHost(host)?.label).toBe(slug);
    }
    expect(validateCustomHostname("dev-studio.example.com")).toBe("dev-studio.example.com");
  });
});

describe("siteRobotsHeaderValue", () => {
  const noindex = "noindex, nofollow, noarchive";

  test("keeps a custom domain indexable whatever the toggle or access", () => {
    for (const searchIndexing of [true, false]) {
      for (const platformAccess of ["project", "public"] as const) {
        expect(siteRobotsHeaderValue({ domainKind: "custom", searchIndexing, platformAccess })).toBeNull();
      }
    }
  });

  test("lets a public Awesomic address be indexed only when the owner turns indexing on", () => {
    expect(
      siteRobotsHeaderValue({ domainKind: "free_subdomain", searchIndexing: false, platformAccess: "public" }),
    ).toBe(noindex);
    // Wire-visible: the Caddy `?X-Robots-Tag` default only stays away when the worker sends a value.
    expect(INDEXABLE_SITE_ROBOTS_HEADER_VALUE).toBe("all");
    expect(
      siteRobotsHeaderValue({ domainKind: "free_subdomain", searchIndexing: true, platformAccess: "public" }),
    ).toBe(INDEXABLE_SITE_ROBOTS_HEADER_VALUE);
  });

  test("never indexes a members-only Awesomic address, even with indexing on", () => {
    expect(
      siteRobotsHeaderValue({ domainKind: "free_subdomain", searchIndexing: true, platformAccess: "project" }),
    ).toBe(noindex);
  });

  test("fails closed on an unknown domain kind or access value", () => {
    expect(
      siteRobotsHeaderValue({ domainKind: "parked" as "custom", searchIndexing: true, platformAccess: "public" }),
    ).toBe(noindex);
    expect(
      siteRobotsHeaderValue({
        domainKind: "free_subdomain",
        searchIndexing: true,
        platformAccess: "team" as "public",
      }),
    ).toBe(noindex);
  });
});
