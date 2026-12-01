import { describe, expect, test } from "bun:test";
import {
  hostnameFromSiteSlug,
  parsePublicSiteHost,
  parseVercelAppHost,
  VERCEL_APP_BASE_DOMAIN,
  validateCustomHostname,
} from "@/api/lib/site-domain-helpers.ts";
import { ALLOWED_ORIGINS } from "@/api/middleware/cors.ts";
import { DEFAULT_CORS_ORIGINS, loadConfigSafe, sitesBaseDomain } from "@/shared/config.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

// Every reader takes this instance's values from `instance-defaults.ts` (Production's private file or
// the open-source override), so these assertions hold in both editions without naming a host.
describe("instance defaults reach their readers", () => {
  test("default CORS origins are the loopback dev origins plus the instance's extra origins", () => {
    expect(DEFAULT_CORS_ORIGINS).toEqual([
      "http://localhost:5173",
      "http://localhost:5174",
      "http://127.0.0.1:5173",
      "http://127.0.0.1:5174",
      ...instanceDefaults.extraCorsOrigins,
    ]);
    expect([...ALLOWED_ORIGINS]).toEqual([...new Set(DEFAULT_CORS_ORIGINS)]);
    const saved = process.env.CORS_ORIGINS;
    delete process.env.CORS_ORIGINS;
    try {
      expect(loadConfigSafe().corsOrigins).toEqual([...DEFAULT_CORS_ORIGINS]);
    } finally {
      if (saved !== undefined) process.env.CORS_ORIGINS = saved;
    }
  });

  test("SITES_BASE_DOMAIN overrides the instance's sites base domain", () => {
    expect(sitesBaseDomain({})).toBe(instanceDefaults.sitesBaseDomain);
    expect(sitesBaseDomain({ SITES_BASE_DOMAIN: " Sites.Example.Test. " })).toBe("sites.example.test");
    expect(sitesBaseDomain({ SITES_BASE_DOMAIN: "  " })).toBe(instanceDefaults.sitesBaseDomain);
  });

  test("generated site hosts parse back to the same slug under the configured base domain", () => {
    expect(VERCEL_APP_BASE_DOMAIN).toBe(sitesBaseDomain());
    const host = hostnameFromSiteSlug("team-landing");
    expect(host).toBe(`team-landing.${VERCEL_APP_BASE_DOMAIN}`);
    expect(parseVercelAppHost(host)).toEqual({ hostname: host, label: "team-landing" });
    expect(parsePublicSiteHost(host)).toEqual({ hostname: host, slug: "team-landing" });
    expect(() => validateCustomHostname(host)).toThrow("reserved");
  });

  test("an empty legacy or local site domain adds no host suffix", () => {
    for (const domain of [instanceDefaults.legacySiteBaseDomain, instanceDefaults.localSiteBaseDomain]) {
      if (domain) expect(() => validateCustomHostname(`x.${domain}`)).toThrow("reserved");
    }
    expect(validateCustomHostname("www.example.org")).toBe("www.example.org");
  });
});
