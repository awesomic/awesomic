/**
 * The static-host resolution query, driven through a real Postgres.
 *
 * The unit suite stubs pool.query and therefore reimplements the SQL's
 * tie-break logic in JS; it cannot prove the shipped LATERAL query. These
 * cases close exactly that gap: real migrations, real rows, asserting the
 * candidate ordering, the page-over-asset priority, the 308 redirect, and
 * content-type cache-control against the live `array_position`/
 * `source_priority` literals.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { signSiteAccessCookieValue, siteAccessSecret, verifySiteAccessGrant } from "../site-platform-access.ts";
import { createSitesRoutes } from "../sites.ts";
import { handlePublicSite } from "../sites-helpers.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("handlePublicSite resolution over a real Postgres", () => {
  let pool: PgPool;
  const ids = {
    team: randomUUID(),
    user: randomUUID(),
    project: randomUUID(),
    site: randomUUID(),
    publish: randomUUID(),
  };
  const label = `serving-db-${ids.site.slice(0, 8)}`;
  const host = `${label}.${instanceDefaults.sitesBaseDomain}`;
  const legacyHost = `${label}.studio.example.test`;
  const bodies: Record<string, string> = {
    "serving-db/pages/index.html": "<home>",
    "serving-db/pages/team.html": "page",
    "serving-db/assets/about/index.html": "about",
    "serving-db/assets/team/index.html": "asset",
    "serving-db/assets/styles.css": "css",
    "serving-db/assets/team.html": "flat team",
    "serving-db/assets/item/1.html": "item one",
    "serving-db/assets/blog/post.html": "flat post",
    "serving-db/assets/blog/post/index.html": "folder post",
    "serving-db/assets/a.css.html": "not css",
  };
  const storage = {
    kind: "local",
    getStream: async (key: string) => new Response(bodies[key] ?? "").body as ReadableStream,
    put: async () => ({ etag: "e" }),
    copy: async () => {},
    head: async () => null,
    delete: async () => {},
  } as unknown as StorageDriver;

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'serving db', $2)`, [
      ids.team,
      `serving-db-${ids.team}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'S', $3)`, [
      ids.user,
      `serving-db-${ids.user}@test.local`,
      ids.team,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Serving DB', $3, 'active', $4, FALSE)`,
      [ids.project, ids.team, `serving-db-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO sites (id, project_id, name, slug, status, created_by, platform_access)
       VALUES ($1, $2, 'Serving DB site', $3, 'published', $4, 'public')`,
      [ids.site, ids.project, `serving-db-${ids.site.slice(0, 8)}`, ids.user],
    );
    await pool.query(
      `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
       VALUES ($1, $2, 'free_subdomain', 'active', TRUE)`,
      [ids.site, host],
    );
    await pool.query(
      `INSERT INTO site_publishes (id, site_id, source_kind, status, storage_prefix, published_at)
       VALUES ($1, $2, 'project_file', 'published', 'serving-db', NOW())`,
      [ids.publish, ids.site],
    );
    await pool.query(`UPDATE sites SET active_publish_id = $1 WHERE id = $2`, [ids.publish, ids.site]);
    await pool.query(
      `INSERT INTO site_publish_pages (publish_id, slug, path, storage_path, content_type, size_bytes)
       VALUES ($1, 'index', '/', 'serving-db/pages/index.html', 'text/html; charset=utf-8', 6),
              ($1, 'team', '/team', 'serving-db/pages/team.html', 'text/html; charset=utf-8', 4)`,
      [ids.publish],
    );
    await pool.query(
      `INSERT INTO site_publish_assets (publish_id, path, storage_path, content_type, size_bytes)
       VALUES ($1, '/about/index.html', 'serving-db/assets/about/index.html', 'text/html; charset=utf-8', 5),
              ($1, '/team/index.html', 'serving-db/assets/team/index.html', 'text/html; charset=utf-8', 5),
              ($1, '/styles.css', 'serving-db/assets/styles.css', 'text/css', 3),
              ($1, '/team.html', 'serving-db/assets/team.html', 'text/html; charset=utf-8', 9),
              ($1, '/item/1.html', 'serving-db/assets/item/1.html', 'text/html; charset=utf-8', 8),
              ($1, '/blog/post.html', 'serving-db/assets/blog/post.html', 'text/html; charset=utf-8', 9),
              ($1, '/blog/post/index.html', 'serving-db/assets/blog/post/index.html', 'text/html; charset=utf-8', 11),
              ($1, '/a.css.html', 'serving-db/assets/a.css.html', 'text/html; charset=utf-8', 7)`,
      [ids.publish],
    );
  });

  function request(path: string): Request {
    return new Request(`https://${host}${path}`, { headers: { host } });
  }

  async function resolve(path: string): Promise<Response> {
    const response = await handlePublicSite(pool as never, request(path), storage);
    if (!response) throw new Error(`expected a response for ${path}`);
    return response;
  }

  test("serves the homepage page row", async () => {
    const response = await resolve("/");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<home>");
  });

  test("never resolves the legacy Studio hostname to the site, even if a request reached the handler", async () => {
    // A user page on <slug>.studio.example.test shares a parent domain with the
    // Studio app, so its scripts could plant cookies the app reads. The server
    // redirects that suffix first; the handler itself must not serve it either.
    const response = await handlePublicSite(
      pool as never,
      new Request(`https://${legacyHost}/`, { headers: { host: legacyHost } }),
      storage,
    );

    expect(response).toBeNull();
  });

  test("resolves a trailing-slash directory through the asset index candidate", async () => {
    const response = await resolve("/about/");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("about");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
  });

  test("308-redirects the slash-less directory form from the normalized path", async () => {
    const response = await resolve("/about?x=1");
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/about/?x=1");
  });

  test("the exact candidate beats the index and .html fallbacks, and a page beats an asset", async () => {
    const response = await resolve("/team");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page");
  });

  test("non-HTML assets keep immutable cache-control", async () => {
    const response = await resolve("/styles.css");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
    expect(response.headers.get("Vary")).toBeNull();
  });

  test("an unknown path is a 404", async () => {
    const response = await resolve("/nope");
    expect(response.status).toBe(404);
  });

  test("opens a page link from its flat .html file", async () => {
    const response = await resolve("/item/1");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("item one");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
  });

  test("a folder index still beats a flat .html file for the same link", async () => {
    const slashed = await resolve("/blog/post/");
    expect(slashed.status).toBe(200);
    expect(await slashed.text()).toBe("folder post");

    const slashless = await resolve("/blog/post");
    expect(slashless.status).toBe(308);
    expect(slashless.headers.get("Location")).toBe("/blog/post/");
  });

  test("a path with an extension never falls back to a .html file", async () => {
    const response = await resolve("/a.css");
    expect(response.status).toBe(404);
  });

  test("a project-only platform site gates pages and assets, while its custom domain remains public", async () => {
    const previousOrigin = process.env.PUBLIC_APP_URL;
    const previousSecret = process.env.SOMIC_SECRET_ENC_KEY;
    const previousSiteRoot = process.env.SITE_ROOT_DOMAIN;
    process.env.PUBLIC_APP_URL = "https://studio.example.test";
    // Subdomain mode: without a site root, this app host would switch sites to /s/<slug>/ links.
    process.env.SITE_ROOT_DOMAIN = VERCEL_APP_BASE_DOMAIN;
    process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
    const customHost = `${label}.example.test`;
    try {
      await pool.query("UPDATE sites SET platform_access = 'project' WHERE id = $1", [ids.site]);
      await pool.query(
        `INSERT INTO site_domains (site_id, hostname, kind, status, is_primary)
         VALUES ($1, $2, 'custom', 'active', FALSE)`,
        [ids.site, customHost],
      );

      const anonymous = await resolve("/");
      expect(anonymous.status).toBe(302);
      const handshake = new URL(anonymous.headers.get("Location") ?? "");
      expect(handshake.origin + handshake.pathname).toBe("https://studio.example.test/api/sites/access");
      expect(handshake.searchParams.get("site")).toBe(ids.site);

      const loopBroken = await resolve("/?__r=1");
      expect(loopBroken.status).toBe(403);
      expect(loopBroken.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
      expect(loopBroken.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await loopBroken.text()).toContain("This page is private.");

      const cookie = signSiteAccessCookieValue(siteAccessSecret(), {
        siteId: ids.site,
        userId: ids.user,
        exp: Date.now() + 60_000,
      });
      const memberRequest = (path: string) =>
        new Request(`https://${host}${path}`, {
          headers: { host, cookie: `__Host-site_access=${cookie}` },
        });
      const memberPage = await handlePublicSite(pool as never, memberRequest("/"), storage);
      expect(memberPage?.status).toBe(200);
      expect(memberPage?.headers.get("Cache-Control")).toBe("private, no-store");
      expect(memberPage?.headers.get("Vary")).toContain("Cookie");
      const memberAsset = await handlePublicSite(pool as never, memberRequest("/styles.css"), storage);
      expect(memberAsset?.status).toBe(200);
      expect(memberAsset?.headers.get("Cache-Control")).toBe("private, no-store");

      const malformed = await handlePublicSite(pool as never, memberRequest("/%E0%A4%A"), storage);
      expect(malformed?.status).toBe(404);
      expect(malformed?.headers.get("Cache-Control")).toBe("private, no-store");
      expect(malformed?.headers.get("Vary")).toContain("Cookie");

      const custom = await handlePublicSite(
        pool as never,
        new Request(`https://${customHost}/styles.css`, { headers: { host: customHost } }),
        storage,
      );
      expect(custom?.status).toBe(200);
      expect(custom?.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(custom?.headers.get("X-Robots-Tag")).toBeNull();
    } finally {
      await pool.query("UPDATE sites SET platform_access = 'public' WHERE id = $1", [ids.site]);
      await pool.query("DELETE FROM site_domains WHERE hostname = $1", [customHost]);
      if (previousOrigin === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = previousOrigin;
      if (previousSecret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousSecret;
      if (previousSiteRoot === undefined) delete process.env.SITE_ROOT_DOMAIN;
      else process.env.SITE_ROOT_DOMAIN = previousSiteRoot;
    }
  });

  test("the handshake uses the DB host and grants only signed-in project viewers", async () => {
    const previousOrigin = process.env.PUBLIC_APP_URL;
    const previousSecret = process.env.SOMIC_SECRET_ENC_KEY;
    const previousSiteRoot = process.env.SITE_ROOT_DOMAIN;
    process.env.PUBLIC_APP_URL = "https://studio.example.test";
    // Subdomain mode: without a site root, this app host would switch sites to /s/<slug>/ links.
    process.env.SITE_ROOT_DOMAIN = VERCEL_APP_BASE_DOMAIN;
    process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
    const routes = createSitesRoutes(pool as never);
    const request = (siteId = ids.site) =>
      new Request(
        `https://studio.example.test/api/sites/access?site=${siteId}&return=${encodeURIComponent("/docs?q=1")}&host=evil.example`,
      );
    const anonymous = {
      userId: "",
      email: "",
      name: "",
      userRole: "user",
      sessionToken: "",
      teamId: null,
      teamName: null,
      teamRole: null,
    };
    try {
      const signedOut = await routes.accessPlatformSite(request(), anonymous);
      expect(signedOut.status).toBe(302);
      expect(new URL(signedOut.headers.get("Location") ?? "").pathname).toBe("/login");
      expect(signedOut.headers.get("Cache-Control")).toBe("private, no-store");
      expect(signedOut.headers.get("Vary")).toContain("Cookie");
      expect(signedOut.headers.get("Referrer-Policy")).toBe("no-referrer");

      const member = await routes.accessPlatformSite(request(), {
        ...anonymous,
        userId: ids.user,
        teamId: ids.team,
        teamRole: "owner",
      });
      const memberLocation = new URL(member.headers.get("Location") ?? "");
      expect(memberLocation.hostname).toBe(host);
      expect(memberLocation.pathname).toBe("/__studio_access");
      expect(
        verifySiteAccessGrant(siteAccessSecret(), memberLocation.searchParams.get("t") ?? "", {
          host,
          siteId: ids.site,
        })?.userId,
      ).toBe(ids.user);
      expect(member.headers.get("Referrer-Policy")).toBe("no-referrer");

      const denied = await routes.accessPlatformSite(request(), { ...anonymous, userId: randomUUID() });
      const deniedLocation = new URL(denied.headers.get("Location") ?? "");
      expect(deniedLocation.hostname).toBe(host);
      expect(deniedLocation.searchParams.get("denied")).toBe("1");
      expect(deniedLocation.hostname).not.toBe("evil.example");
      expect(denied.headers.get("Cache-Control")).toBe("private, no-store");

      expect((await routes.accessPlatformSite(request(randomUUID()), { ...anonymous, userId: ids.user })).status).toBe(
        404,
      );
    } finally {
      if (previousOrigin === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = previousOrigin;
      if (previousSecret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousSecret;
      if (previousSiteRoot === undefined) delete process.env.SITE_ROOT_DOMAIN;
      else process.env.SITE_ROOT_DOMAIN = previousSiteRoot;
    }
  });
});
