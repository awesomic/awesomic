import { describe, expect, mock, test } from "bun:test";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { signSiteAccessCookieValue, siteAccessSecret } from "../site-platform-access.ts";
import { handlePublicSite } from "../sites-helpers.ts";

const NOINDEX = "noindex, nofollow, noarchive";

interface SiteFixture {
  domainKind: "free_subdomain" | "custom";
  platformAccess: "project" | "public";
  searchIndexing: boolean;
  contentType?: string;
}

function harness(site: SiteFixture) {
  const contentType = site.contentType ?? "text/html; charset=utf-8";
  const pool = {
    query: async () => ({
      rows: [
        {
          storage_path: "publish/pages/home.html",
          content_type: contentType,
          size_bytes: 4,
          matched_path: "/",
          domain_kind: site.domainKind,
          site_id: "site-1",
          platform_access: site.platformAccess,
          search_indexing: site.searchIndexing,
          cache_control: contentType.startsWith("text/html") ? "no-cache" : "public, max-age=31536000, immutable",
        },
      ],
    }),
  };
  const storage = {
    kind: "local",
    getStream: mock(async () => new Response("home").body as ReadableStream),
  } as unknown as StorageDriver;
  return { pool, storage };
}

async function serve(site: SiteFixture, hostname: string, path = "/", cookie?: string): Promise<Response> {
  const { pool, storage } = harness(site);
  const headers: Record<string, string> = { host: hostname };
  if (cookie) headers.cookie = cookie;
  const response = await handlePublicSite(
    pool as never,
    new Request(`https://${hostname}${path}`, { headers }),
    storage,
  );
  if (!response) throw new Error("expected a response");
  return response;
}

describe("handlePublicSite search indexing", () => {
  test("keeps a public Awesomic address out of search engines while indexing is off", async () => {
    const response = await serve(
      { domainKind: "free_subdomain", platformAccess: "public", searchIndexing: false },
      `launch-site.${VERCEL_APP_BASE_DOMAIN}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe(NOINDEX);
  });

  test("lets search engines index a public Awesomic address once the owner turns indexing on", async () => {
    const response = await serve(
      { domainKind: "free_subdomain", platformAccess: "public", searchIndexing: true },
      `launch-site.${VERCEL_APP_BASE_DOMAIN}`,
    );
    expect(response.status).toBe(200);
    // An explicit value, so the Caddy edge noindex default does not apply.
    expect(response.headers.get("X-Robots-Tag")).toBe("all");
  });

  test("keeps the short Awesomic-address asset cache when the site is indexable", async () => {
    const response = await serve(
      { domainKind: "free_subdomain", platformAccess: "public", searchIndexing: true, contentType: "text/css" },
      `launch-site.${VERCEL_APP_BASE_DOMAIN}`,
      "/site.css",
    );
    expect(response.headers.get("X-Robots-Tag")).toBe("all");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
  });

  test("never indexes a members-only site, even with indexing on and a signed-in member", async () => {
    const previousOrigin = process.env.PUBLIC_APP_URL;
    const previousSecret = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.PUBLIC_APP_URL = "https://studio.example.test";
    process.env.SOMIC_SECRET_ENC_KEY = "7".repeat(64);
    try {
      const site = { domainKind: "free_subdomain", platformAccess: "project", searchIndexing: true } as const;
      const anonymous = await serve(site, `launch-site.${VERCEL_APP_BASE_DOMAIN}`);
      expect(anonymous.status).toBe(302);

      const cookie = signSiteAccessCookieValue(siteAccessSecret(), {
        siteId: "site-1",
        userId: "user-1",
        exp: Date.now() + 60_000,
      });
      const member = await serve(site, `launch-site.${VERCEL_APP_BASE_DOMAIN}`, "/", `__Host-site_access=${cookie}`);
      expect(member.status).toBe(200);
      expect(member.headers.get("X-Robots-Tag")).toBe(NOINDEX);
    } finally {
      if (previousOrigin === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = previousOrigin;
      if (previousSecret === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousSecret;
    }
  });

  test("serves a custom domain indexable whatever the Awesomic-address settings", async () => {
    for (const site of [
      { domainKind: "custom", platformAccess: "public", searchIndexing: false },
      { domainKind: "custom", platformAccess: "project", searchIndexing: false },
    ] as const) {
      const response = await serve(site, "launch.example.com");
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Robots-Tag")).toBeNull();
    }
  });
});
