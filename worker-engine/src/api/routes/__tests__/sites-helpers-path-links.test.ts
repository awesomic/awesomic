import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import { SITE_PATH_SANDBOX_CSP } from "@/api/lib/site-path-links.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { resolveSiteAccessHandshake, signSiteAccessGrant, siteAccessSecret } from "../site-platform-access.ts";
import { handlePublicSite } from "../sites-helpers.ts";

const APP_HOST = "studio.example.test";
const SITE_ID = "11111111-1111-4111-8111-111111111111";
const previousEnv = { appUrl: process.env.PUBLIC_APP_URL, secret: process.env.SOMIC_SECRET_ENC_KEY };

beforeEach(() => {
  process.env.PUBLIC_APP_URL = `https://${APP_HOST}`;
  process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
});

afterEach(() => {
  if (previousEnv.appUrl === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = previousEnv.appUrl;
  if (previousEnv.secret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = previousEnv.secret;
});

function harness(files: Record<string, string>, platformAccess: "public" | "project" = "public") {
  const calls: unknown[][] = [];
  const pool = {
    query: async (_sql: string, params: unknown[] = []) => {
      calls.push(params);
      const candidates = params[1] as string[];
      const matched = candidates.find((path) => path in files);
      return {
        rows: [
          {
            storage_path: matched ? `store${matched}` : null,
            content_type: matched ? "text/html; charset=utf-8" : null,
            size_bytes: matched ? String(files[matched]?.length) : null,
            matched_path: matched ?? null,
            domain_kind: "free_subdomain",
            site_id: SITE_ID,
            platform_access: platformAccess,
            search_indexing: false,
            publish_id: "publish-1",
            site_config: null,
            cache_control: "no-cache",
          },
        ],
      };
    },
  };
  const storage = {
    getStream: mock(async (key: string) => new Response(files[key.slice("store".length)] ?? "").body),
  } as unknown as StorageDriver;
  return { calls, pool, storage };
}

function appRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://${APP_HOST}${path}`, { headers: { host: APP_HOST, ...headers } });
}

const SUBRESOURCE = { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "style", "sec-fetch-site": "cross-site" };

/** Walk the grant route as the handshake would, returning the access cookie and the capability address. */
async function signIn(pool: unknown, storage: StorageDriver, returnPath = "/?__r=1") {
  const token = signSiteAccessGrant(siteAccessSecret(), {
    siteId: SITE_ID,
    host: APP_HOST,
    userId: "user-1",
    exp: Date.now() + 60_000,
  });
  const granted = await handlePublicSite(
    pool as never,
    appRequest(`/s/launch/__studio_access?return=${encodeURIComponent(returnPath)}&t=${encodeURIComponent(token)}`),
    storage,
  );
  const setCookie = granted?.headers.get("Set-Cookie") ?? "";
  return {
    granted,
    setCookie,
    cookie: setCookie.split(";")[0] ?? "",
    location: granted?.headers.get("Location") ?? "",
  };
}

describe("handlePublicSite on /s/<slug>/ path links", () => {
  test("redirects the bare /s/<slug> address to its folder so relative links resolve", async () => {
    const { pool, storage, calls } = harness({ "/": "home" });
    const response = await handlePublicSite(pool as never, appRequest("/s/launch?x=1"), storage);
    expect(response?.status).toBe(308);
    expect(response?.headers.get("Location")).toBe("/s/launch/?x=1");
    expect(calls).toHaveLength(0);
  });

  test("serves the site's pages by its free hostname, with the in-site path", async () => {
    const { pool, storage, calls } = harness({ "/": "home", "/about.css": "css" });
    const home = await handlePublicSite(pool as never, appRequest("/s/launch/"), storage);
    expect(home?.status).toBe(200);
    expect(await home?.text()).toBe("home");
    expect(calls[0]?.slice(0, 4)).toEqual([
      `launch.${VERCEL_APP_BASE_DOMAIN}`,
      ["/", "/index.html"],
      "launch",
      `launch.${VERCEL_APP_BASE_DOMAIN}`,
    ]);
    const asset = await handlePublicSite(pool as never, appRequest("/s/launch/about.css"), storage);
    expect(asset?.status).toBe(200);
  });

  test("writes folder redirects under the site prefix", async () => {
    const { pool, storage } = harness({ "/about/index.html": "about" });
    const response = await handlePublicSite(pool as never, appRequest("/s/launch/about?q=1"), storage);
    expect(response?.status).toBe(308);
    expect(response?.headers.get("Location")).toBe("/s/launch/about/?q=1");
  });

  test("answers a missing path with 404", async () => {
    const { pool, storage } = harness({});
    const response = await handlePublicSite(pool as never, appRequest("/s/launch/missing.css"), storage);
    expect(response?.status).toBe(404);
  });

  test("sends a members-only site through sign-in and accepts the grant on its prefixed access route", async () => {
    const { pool, storage } = harness({ "/": "home" }, "project");
    const response = await handlePublicSite(pool as never, appRequest("/s/launch/"), storage);
    expect(response?.status).toBe(302);
    const handshake = new URL(response?.headers.get("Location") ?? "");
    expect(handshake.origin).toBe(`https://${APP_HOST}`);
    expect(handshake.pathname).toBe("/api/sites/access");
    expect(handshake.searchParams.get("return")).toBe("/?__r=1");

    const denied = await handlePublicSite(
      pool as never,
      appRequest("/s/launch/__studio_access?return=%2F&denied=1"),
      storage,
    );
    expect(denied?.status).toBe(403);
  });

  test("a grant sets a path-scoped cross-site cookie and lands on the viewer's capability address", async () => {
    const { pool, storage } = harness({ "/": "home", "/a.css": "css" }, "project");
    const { granted, setCookie, cookie, location } = await signIn(pool, storage);
    expect(granted?.status).toBe(302);
    expect(setCookie).toContain("__Secure-site_access=");
    expect(setCookie).toContain("SameSite=None");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/s/launch/");
    expect(location).toMatch(/^\/s\/launch\/~[A-Za-z0-9_-]{32}\/\?__r=1$/);

    const settled = await handlePublicSite(pool as never, appRequest(location, { cookie }), storage);
    expect(settled?.status).toBe(302);
    const home = settled?.headers.get("Location") ?? "";
    expect(home).toBe(location.replace("?__r=1", ""));

    const page = await handlePublicSite(pool as never, appRequest(home, { cookie }), storage);
    expect(page?.status).toBe(200);
    expect(await page?.text()).toBe("home");
    const asset = await handlePublicSite(
      pool as never,
      appRequest(`${home}a.css`, { cookie, ...SUBRESOURCE }),
      storage,
    );
    expect(asset?.status).toBe(200);
    expect(asset?.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
  });

  test("a members-only file needs both the cookie and the matching capability", async () => {
    const { pool, storage } = harness({ "/": "home", "/a.css": "css" }, "project");
    const { cookie, location } = await signIn(pool, storage, "/");
    const capabilityBase = location.slice(0, location.lastIndexOf("/"));

    // Another site's page including this file sends the cookie, but cannot know the segment.
    const noCapability = await handlePublicSite(
      pool as never,
      appRequest("/s/launch/a.css", { cookie, ...SUBRESOURCE }),
      storage,
    );
    expect(noCapability?.status).toBe(403);
    const wrong = await handlePublicSite(
      pool as never,
      appRequest(`/s/launch/~${"B".repeat(32)}/a.css`, { cookie, ...SUBRESOURCE }),
      storage,
    );
    expect(wrong?.status).toBe(403);
    // A shared capability address without the viewer's cookie gets nothing either.
    const noCookie = await handlePublicSite(pool as never, appRequest(`${capabilityBase}/a.css`, SUBRESOURCE), storage);
    expect(noCookie?.status).toBe(403);
    const noCookiePage = await handlePublicSite(pool as never, appRequest(`${capabilityBase}/`), storage);
    expect(noCookiePage?.status).toBe(302);
    expect(new URL(noCookiePage?.headers.get("Location") ?? "").pathname).toBe("/api/sites/access");

    // Opening the plain link with the cookie moves the page load onto the capability address.
    const plainLoad = await handlePublicSite(pool as never, appRequest("/s/launch/?x=1", { cookie }), storage);
    expect(plainLoad?.status).toBe(302);
    expect(plainLoad?.headers.get("Location")).toBe(`${capabilityBase}/?x=1`);
  });

  test("every path-link response runs sandboxed, never as the app origin", async () => {
    const { pool, storage } = harness({ "/": "<script>localStorage</script>" });
    const page = await handlePublicSite(pool as never, appRequest("/s/launch/"), storage);
    expect(page?.headers.get("Content-Security-Policy")).toBe(SITE_PATH_SANDBOX_CSP);
    expect(SITE_PATH_SANDBOX_CSP).toContain("sandbox ");
    expect(SITE_PATH_SANDBOX_CSP).not.toContain("allow-same-origin");
    expect(SITE_PATH_SANDBOX_CSP).not.toContain("allow-top-navigation");
    expect(page?.headers.get("Referrer-Policy")).toBe("no-referrer");
    const bare = await handlePublicSite(pool as never, appRequest("/s/launch"), storage);
    expect(bare?.headers.get("Content-Security-Policy")).toBe(SITE_PATH_SANDBOX_CSP);
    const missing = await handlePublicSite(pool as never, appRequest("/s/launch/nope.css"), storage);
    expect(missing?.headers.get("Content-Security-Policy")).toBe(SITE_PATH_SANDBOX_CSP);
  });

  test("leaves /s/<slug> on a custom domain to that domain's own site", async () => {
    const { pool, storage, calls } = harness({ "/s/x/index.html": "custom page" });
    const response = await handlePublicSite(
      pool as never,
      new Request("https://www.customer.example/s/x/", { headers: { host: "www.customer.example" } }),
      storage,
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("custom page");
    expect(calls[0]?.[0]).toBe("www.customer.example");
    expect(calls[0]?.[1]).toEqual(["/s/x", "/s/x/index.html", "/s/x.html"]);
  });

  test("leaves /s/ paths alone when the server has the Site wildcard", async () => {
    process.env.PUBLIC_APP_URL = "http://localhost:5173";
    const { pool, storage } = harness({ "/": "home" });
    const response = await handlePublicSite(
      pool as never,
      new Request("http://localhost:5173/s/launch/", { headers: { host: "localhost:5173" } }),
      storage,
    );
    expect(response).toBeNull();
  });
});

describe("resolveSiteAccessHandshake on path links", () => {
  test("returns the visitor to the prefixed access route on the app host", async () => {
    let call = 0;
    const pool = {
      query: async () => {
        call += 1;
        return call === 1
          ? { rows: [{ project_id: "project-1", slug: "launch", hostname: `launch.${VERCEL_APP_BASE_DOMAIN}` }] }
          : { rows: [] };
      },
    };
    const response = await resolveSiteAccessHandshake(pool as never, {
      siteId: SITE_ID,
      returnPath: "/about",
      ctx: { userId: "user-1", userRole: "user", teamId: null, teamRole: null } as never,
      appOrigin: `https://${APP_HOST}`,
    });
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin).toBe(`https://${APP_HOST}`);
    expect(location.pathname).toBe("/s/launch/__studio_access");
    expect(location.searchParams.get("return")).toBe("/about");
    expect(location.searchParams.get("denied")).toBe("1");
  });
});
