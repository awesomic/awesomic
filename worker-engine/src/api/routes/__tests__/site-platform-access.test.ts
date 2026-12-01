import { describe, expect, test } from "bun:test";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import {
  buildSiteAccessCookie,
  enforcePlatformSiteAccess,
  normalizeSiteReturnPath,
  signSiteAccessCookieValue,
  signSiteAccessGrant,
  siteAccessSecret,
  verifySiteAccessCookieValue,
  verifySiteAccessGrant,
} from "../site-platform-access.ts";

const SECRET = Buffer.alloc(32, 7);
const SITE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const HOST = `launch.${VERCEL_APP_BASE_DOMAIN}`;
const NOW = 1_800_000_000_000;

describe("site platform access tokens", () => {
  test("accepts a valid handshake grant and binds it to expiry, host, and site", () => {
    const token = signSiteAccessGrant(SECRET, {
      siteId: SITE_ID,
      host: HOST,
      userId: USER_ID,
      exp: NOW + 60_000,
    });

    expect(verifySiteAccessGrant(SECRET, token, { host: HOST, siteId: SITE_ID, now: NOW })).toEqual({
      typ: "grant",
      siteId: SITE_ID,
      host: HOST,
      userId: USER_ID,
      exp: NOW + 60_000,
    });
    expect(
      verifySiteAccessGrant(SECRET, token, { host: `other.${VERCEL_APP_BASE_DOMAIN}`, siteId: SITE_ID, now: NOW }),
    ).toBeNull();
    expect(
      verifySiteAccessGrant(SECRET, token, {
        host: HOST,
        siteId: "33333333-3333-4333-8333-333333333333",
        now: NOW,
      }),
    ).toBeNull();
    expect(verifySiteAccessGrant(SECRET, token, { host: HOST, siteId: SITE_ID, now: NOW + 60_001 })).toBeNull();
    expect(
      verifySiteAccessGrant(SECRET, `${token.slice(0, -1)}x`, { host: HOST, siteId: SITE_ID, now: NOW }),
    ).toBeNull();
  });

  test("signs a site-bound cookie and rejects expiry, another site, and tampering", () => {
    const value = signSiteAccessCookieValue(SECRET, { siteId: SITE_ID, userId: USER_ID, exp: NOW + 900_000 });
    expect(verifySiteAccessCookieValue(SECRET, value, { siteId: SITE_ID, now: NOW })).toEqual({
      typ: "cookie",
      siteId: SITE_ID,
      userId: USER_ID,
      exp: NOW + 900_000,
    });
    expect(
      verifySiteAccessCookieValue(SECRET, value, {
        siteId: "33333333-3333-4333-8333-333333333333",
        now: NOW,
      }),
    ).toBeNull();
    expect(verifySiteAccessCookieValue(SECRET, value, { siteId: SITE_ID, now: NOW + 900_001 })).toBeNull();
    expect(verifySiteAccessCookieValue(SECRET, `${value}x`, { siteId: SITE_ID, now: NOW })).toBeNull();
    expect(
      verifySiteAccessCookieValue(
        SECRET,
        signSiteAccessGrant(SECRET, { siteId: SITE_ID, host: HOST, userId: USER_ID, exp: NOW + 60_000 }),
        { siteId: SITE_ID, now: NOW },
      ),
    ).toBeNull();
    expect(verifySiteAccessGrant(SECRET, value, { host: HOST, siteId: SITE_ID, now: NOW })).toBeNull();
  });

  test("uses a secure host-only cookie in HTTPS and the local cookie convention over HTTP", () => {
    const secure = buildSiteAccessCookie(new Request(`https://launch.${VERCEL_APP_BASE_DOMAIN}/`), "signed");
    expect(secure).toBe("__Host-site_access=signed; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900");
    const local = buildSiteAccessCookie(new Request("http://launch.sites.localhost/"), "signed");
    expect(local).toBe("site_access=signed; HttpOnly; SameSite=Lax; Path=/; Max-Age=900");
  });

  test("exchanges a host-bound grant for the short-lived site cookie", () => {
    const previousSecret = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
    try {
      // Runtime signing derives its own subkey, so mint through that same public boundary.
      const runtimeSecret = siteAccessSecret();
      const token = signSiteAccessGrant(runtimeSecret, {
        siteId: SITE_ID,
        host: HOST,
        userId: USER_ID,
        exp: Date.now() + 60_000,
      });
      const response = enforcePlatformSiteAccess(
        new Request(
          `https://${HOST}/__studio_access?t=${encodeURIComponent(token)}&return=${encodeURIComponent("/docs?q=1")}`,
          { headers: { host: HOST } },
        ),
        { siteId: SITE_ID, host: HOST, platformAccess: "project" },
      );
      expect(response?.status).toBe(302);
      expect(response?.headers.get("Location")).toBe("/docs?q=1");
      expect(response?.headers.get("Set-Cookie")).toStartWith("__Host-site_access=");
      expect(response?.headers.get("Set-Cookie")).not.toContain("Domain=");
      expect(response?.headers.get("Referrer-Policy")).toBe("no-referrer");
    } finally {
      if (previousSecret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousSecret;
    }
  });

  test("refuses sibling-origin subresources even with a valid cookie, while navigation and same-origin loads work", () => {
    const previousOrigin = process.env.PUBLIC_APP_URL;
    const previousSecret = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.PUBLIC_APP_URL = "https://studio.example.test";
    process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
    try {
      const cookie = signSiteAccessCookieValue(siteAccessSecret(), {
        siteId: SITE_ID,
        userId: USER_ID,
        exp: Date.now() + 60_000,
      });
      const request = (site: string, mode: string) =>
        new Request(`https://${HOST}/app.js`, {
          headers: {
            cookie: `__Host-site_access=${cookie}`,
            "Sec-Fetch-Mode": mode,
            "Sec-Fetch-Site": site,
          },
        });
      const crossOrigin = enforcePlatformSiteAccess(request("same-site", "no-cors"), {
        siteId: SITE_ID,
        host: HOST,
        platformAccess: "project",
      });
      expect(crossOrigin?.status).toBe(403);
      expect(crossOrigin?.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
      expect(crossOrigin?.headers.get("Cache-Control")).toBe("private, no-store");
      const iframeNavigation = enforcePlatformSiteAccess(
        new Request(`https://${HOST}/app`, {
          headers: {
            cookie: `__Host-site_access=${cookie}`,
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "same-site",
            "Sec-Fetch-Dest": "iframe",
          },
        }),
        { siteId: SITE_ID, host: HOST, platformAccess: "project" },
      );
      expect(iframeNavigation?.status).toBe(403);
      expect(
        enforcePlatformSiteAccess(request("same-site", "navigate"), {
          siteId: SITE_ID,
          host: HOST,
          platformAccess: "project",
        }),
      ).toBeNull();
      expect(
        enforcePlatformSiteAccess(request("same-origin", "no-cors"), {
          siteId: SITE_ID,
          host: HOST,
          platformAccess: "project",
        }),
      ).toBeNull();
    } finally {
      if (previousOrigin === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = previousOrigin;
      if (previousSecret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousSecret;
    }
  });

  test("removes the loop marker after a valid cookie", () => {
    const previousSecret = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
    try {
      const cookie = signSiteAccessCookieValue(siteAccessSecret(), {
        siteId: SITE_ID,
        userId: USER_ID,
        exp: Date.now() + 60_000,
      });
      const response = enforcePlatformSiteAccess(
        new Request(`https://${HOST}/docs?x=1&__r=1`, {
          headers: { cookie: `__Host-site_access=${cookie}` },
        }),
        { siteId: SITE_ID, host: HOST, platformAccess: "project" },
      );
      expect(response?.status).toBe(302);
      expect(response?.headers.get("Location")).toBe("/docs?x=1");
    } finally {
      if (previousSecret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousSecret;
    }
  });
});

describe("site access return path", () => {
  test.each([
    ["/a", "/a"],
    ["//evil.com", "/"],
    ["/\\evil", "/"],
    ["https://x", "/"],
    ["", "/"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeSiteReturnPath(input)).toBe(expected);
  });
});
