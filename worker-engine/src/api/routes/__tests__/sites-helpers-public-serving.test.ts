import { describe, expect, mock, test } from "bun:test";
import { VERCEL_APP_BASE_DOMAIN } from "@/api/lib/site-domain-helpers.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { handlePublicSite } from "../sites-helpers.ts";

interface PublishedFileFixture {
  path: string;
  source: "page" | "asset";
  storagePath: string;
  contentType: string;
  body: string;
}

interface QueryCall {
  sql: string;
  params: unknown[];
}

const HOSTNAME = `launch-site.${VERCEL_APP_BASE_DOMAIN}`;
const PLATFORM_SITE_ROBOTS = "noindex, nofollow, noarchive";

function publicSiteHarness(
  fixtures: PublishedFileFixture[],
  domainKind: "free_subdomain" | "custom" = "free_subdomain",
  domainExistsWithoutFile = false,
) {
  const calls: QueryCall[] = [];
  const reads: string[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const candidates = params[1] as string[];
      const winner = fixtures
        .filter((fixture) => candidates.includes(fixture.path))
        .sort((left, right) => {
          const candidateDifference = candidates.indexOf(left.path) - candidates.indexOf(right.path);
          if (candidateDifference !== 0) return candidateDifference;
          return Number(left.source === "asset") - Number(right.source === "asset");
        })[0];
      if (!winner) {
        return {
          rows: domainExistsWithoutFile
            ? [
                {
                  storage_path: null,
                  content_type: null,
                  size_bytes: null,
                  matched_path: null,
                  domain_kind: domainKind,
                  site_id: "site-1",
                  platform_access: "public",
                  cache_control: null,
                },
              ]
            : [],
        };
      }
      return {
        rows: [
          {
            storage_path: winner.storagePath,
            content_type: winner.contentType,
            size_bytes: winner.body.length,
            matched_path: winner.path,
            domain_kind: domainKind,
            site_id: "site-1",
            platform_access: "public",
            cache_control: winner.contentType.toLowerCase().startsWith("text/html")
              ? "no-cache"
              : "public, max-age=31536000, immutable",
          },
        ],
      };
    },
  };
  const storage: StorageDriver = {
    kind: "local",
    getStream: mock(async (key) => {
      reads.push(key);
      const fixture = fixtures.find((candidate) => candidate.storagePath === key);
      return new Response(fixture?.body ?? "").body as ReadableStream;
    }),
    put: mock(async () => ({ etag: "etag" })),
    copy: mock(async () => {}),
    head: mock(async () => null),
    delete: mock(async () => {}),
  };

  return { calls, pool, reads, storage };
}

function publicRequest(path: string, method = "GET", hostname = HOSTNAME): Request {
  return new Request(`https://${hostname}${path}`, {
    method,
    headers: { host: hostname },
  });
}

function requireResponse(response: Response | null): Response {
  if (!response) throw new Error("Expected handlePublicSite to return a response");
  return response;
}

describe("handlePublicSite static-host resolution", () => {
  test("serves the canonical sites-domain host", async () => {
    const fixture = {
      path: "/",
      source: "page" as const,
      storagePath: "publish/pages/home.html",
      contentType: "text/html; charset=utf-8",
      body: "home",
    };
    const canonical = publicSiteHarness([fixture]);

    const response = await handlePublicSite(canonical.pool as never, publicRequest("/"), canonical.storage);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("X-Robots-Tag")).toBe(PLATFORM_SITE_ROBOTS);
    expect(canonical.calls[0]?.params.slice(0, 4)).toEqual([
      `launch-site.${VERCEL_APP_BASE_DOMAIN}`,
      ["/", "/index.html"],
      "launch-site",
      `launch-site.${VERCEL_APP_BASE_DOMAIN}`,
    ]);
  });

  test("never looks up the legacy Studio alias by slug", async () => {
    const legacy = publicSiteHarness([]);
    await handlePublicSite(legacy.pool as never, publicRequest("/", "GET", "launch-site.studio.example.test"));
    // Only an exact hostname match could resolve it, and no Site row carries that suffix.
    expect(legacy.calls[0]?.params.slice(2, 4)).toEqual(["", ""]);
  });

  test("fails an unknown canonical hostname closed instead of falling through", async () => {
    const harness = publicSiteHarness([]);

    const response = requireResponse(
      await handlePublicSite(
        harness.pool as never,
        publicRequest("/", "GET", `unknown-sites-proof.${VERCEL_APP_BASE_DOMAIN}`),
        harness.storage,
      ),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("X-Robots-Tag")).toBe(PLATFORM_SITE_ROBOTS);
  });

  test("does not suppress indexing on a resolved custom domain", async () => {
    const fixture = {
      path: "/",
      source: "page" as const,
      storagePath: "publish/pages/custom-home.html",
      contentType: "text/html; charset=utf-8",
      body: "custom home",
    };
    const custom = publicSiteHarness([fixture], "custom");

    const response = requireResponse(
      await handlePublicSite(custom.pool as never, publicRequest("/", "GET", "launch.example.com"), custom.storage),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBeNull();

    const missing = publicSiteHarness([], "custom", true);
    const missingResponse = requireResponse(
      await handlePublicSite(
        missing.pool as never,
        publicRequest("/missing", "GET", "launch.example.com"),
        missing.storage,
      ),
    );
    expect(missingResponse.status).toBe(404);
    expect(missingResponse.headers.get("X-Robots-Tag")).toBeNull();
  });

  test("serves a trailing-slash directory through its published asset index", async () => {
    const harness = publicSiteHarness([
      {
        path: "/about/index.html",
        source: "asset",
        storagePath: "publish/assets/about/index.html",
        contentType: "text/html; charset=utf-8",
        body: "<h1>About</h1>",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/about/"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<h1>About</h1>");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]?.params[1]).toEqual(["/about", "/about/index.html", "/about.html"]);
    expect(harness.calls[0]?.sql).toContain("spp.path = ANY($2::text[])");
    expect(harness.calls[0]?.sql).toContain("spa.path = ANY($2::text[])");
    expect(harness.calls[0]?.sql).toContain("array_position($2::text[], spp.path)");
  });

  test("redirects a slash-less directory match and preserves its query string", async () => {
    const harness = publicSiteHarness([
      {
        path: "/about/index.html",
        source: "asset",
        storagePath: "publish/assets/about/index.html",
        contentType: "text/html",
        body: "<h1>About</h1>",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/about?from=nav&mode=full"), harness.storage),
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/about/?from=nav&mode=full");
    expect(harness.reads).toEqual([]);
    expect(harness.calls[0]?.params[1]).toEqual(["/about", "/about/index.html", "/about.html"]);
  });

  test("prefers an exact asset over the index fallback", async () => {
    const harness = publicSiteHarness([
      {
        path: "/about",
        source: "asset",
        storagePath: "publish/assets/about",
        contentType: "text/html",
        body: "exact",
      },
      {
        path: "/about/index.html",
        source: "page",
        storagePath: "publish/pages/about-index.html",
        contentType: "text/html",
        body: "fallback",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/about"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("exact");
    expect(harness.reads).toEqual(["publish/assets/about"]);
    expect(harness.calls[0]?.sql).toContain("ORDER BY matched.candidate_position ASC");
  });

  test("prefers a page over an asset at the same candidate path", async () => {
    const harness = publicSiteHarness([
      {
        path: "/contact.html",
        source: "asset",
        storagePath: "publish/assets/contact.html",
        contentType: "text/html",
        body: "asset",
      },
      {
        path: "/contact.html",
        source: "page",
        storagePath: "publish/pages/contact.html",
        contentType: "text/html",
        body: "page",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/contact.html"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page");
    expect(harness.reads).toEqual(["publish/pages/contact.html"]);
    expect(harness.calls[0]?.sql).toContain("matched.source_priority ASC");
  });

  test("derives cache control from content type for pages and assets", async () => {
    const htmlHarness = publicSiteHarness([
      {
        path: "/document",
        source: "asset",
        storagePath: "publish/assets/document",
        contentType: "text/html; charset=utf-8",
        body: "html",
      },
    ]);
    const cssHarness = publicSiteHarness([
      {
        path: "/styles.css",
        source: "page",
        storagePath: "publish/pages/styles.css",
        contentType: "text/css; charset=utf-8",
        body: "css",
      },
    ]);
    const pngHarness = publicSiteHarness([
      {
        path: "/logo.png",
        source: "asset",
        storagePath: "publish/assets/logo.png",
        contentType: "image/png",
        body: "png",
      },
    ]);

    const htmlResponse = requireResponse(
      await handlePublicSite(htmlHarness.pool as never, publicRequest("/document"), htmlHarness.storage),
    );
    const cssResponse = requireResponse(
      await handlePublicSite(cssHarness.pool as never, publicRequest("/styles.css"), cssHarness.storage),
    );
    const pngResponse = requireResponse(
      await handlePublicSite(pngHarness.pool as never, publicRequest("/logo.png"), pngHarness.storage),
    );

    expect(htmlResponse.headers.get("Cache-Control")).toBe("no-cache");
    expect(cssResponse.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(pngResponse.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(htmlHarness.calls[0]?.sql).toContain(
      "CASE WHEN lower(published_file.content_type) LIKE 'text/html%' THEN 'no-cache'",
    );
  });

  test("keeps unknown paths as 404 responses", async () => {
    const harness = publicSiteHarness([]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/missing"), harness.storage),
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found");
    expect(harness.reads).toEqual([]);
    expect(harness.calls[0]?.params[1]).toEqual(["/missing", "/missing/index.html", "/missing.html"]);
  });

  test("keeps the homepage exact match behavior unchanged", async () => {
    const harness = publicSiteHarness([
      {
        path: "/",
        source: "page",
        storagePath: "publish/pages/home.html",
        contentType: "text/html; charset=utf-8",
        body: "home",
      },
      {
        path: "/index.html",
        source: "asset",
        storagePath: "publish/assets/index.html",
        contentType: "text/html; charset=utf-8",
        body: "index fallback",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("home");
    expect(harness.reads).toEqual(["publish/pages/home.html"]);
    expect(harness.calls[0]?.params[1]).toEqual(["/", "/index.html"]);
  });

  test("a double-slash request cannot become a scheme-relative open redirect", async () => {
    const harness = publicSiteHarness([
      {
        path: "/evil.example.com/index.html",
        source: "asset",
        storagePath: "publish/assets/evil.example.com/index.html",
        contentType: "text/html; charset=utf-8",
        body: "<h1>content</h1>",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("//evil.example.com?x=1"), harness.storage),
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("/evil.example.com/?x=1");
  });

  test("a trailing-slash request still serves the registered page at the slash-less path", async () => {
    const harness = publicSiteHarness([
      {
        path: "/about",
        source: "page",
        storagePath: "publish/pages/about.html",
        contentType: "text/html; charset=utf-8",
        body: "<h1>Registered about</h1>",
      },
    ]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/about/"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<h1>Registered about</h1>");
    expect(harness.calls[0]?.params[1]).toEqual(["/about", "/about/index.html", "/about.html"]);
  });
});

describe("handlePublicSite page links stored as flat .html files", () => {
  const htmlFile = (path: string, body: string, source: "page" | "asset" = "asset"): PublishedFileFixture => ({
    path,
    source,
    storagePath: `publish/${source}s${path}`,
    contentType: "text/html; charset=utf-8",
    body,
  });

  test("opens /item/1 from a flat item/1.html file", async () => {
    const harness = publicSiteHarness([htmlFile("/item/1.html", "<h1>Item 1</h1>")]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/item/1"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<h1>Item 1</h1>");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
    expect(harness.reads).toEqual(["publish/assets/item/1.html"]);
    expect(harness.calls[0]?.params[1]).toEqual(["/item/1", "/item/1/index.html", "/item/1.html"]);
  });

  test("a folder index still wins over a flat .html file for the same link", async () => {
    const harness = publicSiteHarness([
      htmlFile("/blog/post.html", "flat"),
      htmlFile("/blog/post/index.html", "folder"),
    ]);

    const slashed = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/blog/post/"), harness.storage),
    );
    const slashless = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/blog/post"), harness.storage),
    );

    expect(slashed.status).toBe(200);
    expect(await slashed.text()).toBe("folder");
    expect(slashless.status).toBe(308);
    expect(slashless.headers.get("Location")).toBe("/blog/post/");
    expect(harness.reads).toEqual(["publish/assets/blog/post/index.html"]);
  });

  test("an exact file still wins over a flat .html file", async () => {
    const harness = publicSiteHarness([htmlFile("/about", "exact", "page"), htmlFile("/about.html", "flat")]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/about"), harness.storage),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("exact");
  });

  test("a path with an extension never falls back to a .html file", async () => {
    const harness = publicSiteHarness([htmlFile("/a.css.html", "not a stylesheet")]);

    const response = requireResponse(
      await handlePublicSite(harness.pool as never, publicRequest("/a.css"), harness.storage),
    );

    expect(response.status).toBe(404);
    expect(harness.reads).toEqual([]);
    expect(harness.calls[0]?.params[1]).toEqual(["/a.css", "/a.css/index.html"]);
  });
});
