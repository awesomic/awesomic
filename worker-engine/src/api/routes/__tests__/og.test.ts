/**
 * Route tests for the Open Graph share-card handler.
 */

import { describe, expect, test } from "bun:test";
import {
  buildOgHtml,
  CRAWLER_USER_AGENTS,
  createOgRouteHandler,
  DEFAULT_OG_IMAGE_URL,
  isCrawlerUserAgent,
  isOgSharePath,
  NEUTRAL_DESCRIPTION,
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  type OgGalleryItem,
  type OgRouteDeps,
  ogScreenshotArtifactPath,
  parseOgTarget,
  resolveOgMeta,
  shouldServeOgCard,
  stripOgPrefix,
} from "../og.ts";

const ORIGIN = "https://studio.example.test";
/** The instance share image as the card shows it: absolute, or resolved on the request origin. */
const DEFAULT_IMAGE = DEFAULT_OG_IMAGE_URL.startsWith("http")
  ? DEFAULT_OG_IMAGE_URL
  : `${ORIGIN}${DEFAULT_OG_IMAGE_URL}`;

function deps(overrides: Partial<OgRouteDeps> = {}): OgRouteDeps {
  return {
    getGalleryItem: async () => null,
    isPreviewPublic: async () => false,
    ...overrides,
  };
}

async function metaFor(pathname: string, search = "", d = deps()) {
  return resolveOgMeta(parseOgTarget(pathname, search), ORIGIN, d);
}

describe("parseOgTarget", () => {
  test("strips the /og prefix and classifies chat links", () => {
    expect(parseOgTarget("/og/tasks/abc", "").kind).toBe("chat");
    expect(parseOgTarget("/og/projects/abc", "").kind).toBe("chat");
    expect(stripOgPrefix("/og/tasks/abc")).toBe("/tasks/abc");
  });

  test("parses showcase item id", () => {
    expect(parseOgTarget("/og/showcase/item-1", "")).toEqual({
      kind: "showcase",
      itemId: "item-1",
      realPath: "/showcase/item-1",
    });
  });

  test("parses preview session id + file from query", () => {
    const t = parseOgTarget("/og/share/agent/sess-1/preview", "?file=index.html");
    expect(t).toEqual({
      kind: "preview",
      sessionId: "sess-1",
      file: "index.html",
      realPath: "/share/agent/sess-1/preview?file=index.html",
    });
  });

  test("unknown paths fall through", () => {
    expect(parseOgTarget("/og/random", "").kind).toBe("unknown");
  });
});

describe("resolveOgMeta image + privacy gate", () => {
  test("chat links always get the neutral default image (no leak)", async () => {
    const meta = await metaFor("/og/tasks/secret-task-id");
    expect(meta.imageUrl).toBe(DEFAULT_IMAGE);
    expect(meta.title).toBe("Awesomic");
    expect(meta.canonicalUrl).toBe(`${ORIGIN}/tasks/secret-task-id`);
  });

  test("private preview returns default image and no details", async () => {
    const called: string[] = [];
    const meta = await metaFor(
      "/og/share/agent/sess-1/preview",
      "?file=index.html",
      deps({
        isPreviewPublic: async () => false,
        previewScreenshotUrl: async (s) => {
          called.push(s);
          return "/artifacts/og/sess-1/x.jpg";
        },
      }),
    );
    expect(meta.imageUrl).toBe(DEFAULT_IMAGE);
    expect(called).toEqual([]);
  });

  test("public preview uses the screenshot image but keeps neutral title + subtitle", async () => {
    const meta = await metaFor(
      "/og/share/agent/sess-1/preview",
      "?file=index.html",
      deps({
        isPreviewPublic: async () => true,
        previewScreenshotUrl: async () => "/artifacts/og/sess-1/x.jpg",
      }),
    );
    expect(meta.imageUrl).toBe(`${ORIGIN}/api/artifacts/og/sess-1/x.jpg`);
    expect(meta.title).toBe("Awesomic");
    expect(meta.description).toBe(NEUTRAL_DESCRIPTION);
  });

  test("public preview without a screenshot falls back to default", async () => {
    const meta = await metaFor(
      "/og/share/agent/sess-1/preview",
      "?file=index.html",
      deps({ isPreviewPublic: async () => true }),
    );
    expect(meta.imageUrl).toBe(DEFAULT_IMAGE);
  });

  test("published showcase item uses its thumbnail but keeps neutral title + subtitle", async () => {
    const item: OgGalleryItem = { thumbnailUrl: "/artifacts/gallery/item-1.jpg" };
    const meta = await metaFor("/og/showcase/item-1", "", deps({ getGalleryItem: async () => item }));
    expect(meta.title).toBe("Awesomic");
    expect(meta.description).toBe(NEUTRAL_DESCRIPTION);
    expect(meta.imageUrl).toBe(`${ORIGIN}/api/artifacts/gallery/item-1.jpg`);
  });

  test("missing showcase item falls back to neutral default", async () => {
    const meta = await metaFor("/og/showcase/gone", "", deps({ getGalleryItem: async () => null }));
    expect(meta.imageUrl).toBe(DEFAULT_IMAGE);
    expect(meta.title).toBe("Awesomic");
  });
});

describe("ogScreenshotArtifactPath", () => {
  test("is deterministic per session+file", () => {
    const a = ogScreenshotArtifactPath("sess-1", "index.html");
    const b = ogScreenshotArtifactPath("sess-1", "index.html");
    expect(a).toBe(b);
    expect(a).toMatch(/^\/artifacts\/og\/sess-1\/[0-9a-f]{16}\.jpg$/);
  });

  test("differs by file", () => {
    expect(ogScreenshotArtifactPath("sess-1", "a.html")).not.toBe(ogScreenshotArtifactPath("sess-1", "b.html"));
  });
});

describe("buildOgHtml", () => {
  test("emits the required OG + Twitter tags and dimensions", () => {
    const html = buildOgHtml({
      title: "T",
      description: "D",
      imageUrl: "https://x/y.gif",
      canonicalUrl: "https://x/z",
      redirectUrl: "https://x/z",
    });
    expect(html).toContain('property="og:image" content="https://x/y.gif"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain(`content="${OG_IMAGE_WIDTH}"`);
    expect(html).toContain(`content="${OG_IMAGE_HEIGHT}"`);
    expect(html).toContain('http-equiv="refresh"');
  });

  test("escapes user-controlled title to prevent HTML injection", () => {
    const html = buildOgHtml({
      title: '"><script>alert(1)</script>',
      description: "D",
      imageUrl: "https://x/y.gif",
      canonicalUrl: "https://x/z",
      redirectUrl: "https://x/z",
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("isCrawlerUserAgent", () => {
  test("matches known crawlers case-insensitively", () => {
    expect(isCrawlerUserAgent("facebookexternalhit/1.1")).toBe(true);
    expect(isCrawlerUserAgent("Mozilla/5.0 (compatible; Slackbot-LinkExpanding 1.0)")).toBe(true);
    expect(CRAWLER_USER_AGENTS.length).toBeGreaterThan(0);
  });

  test("rejects a normal browser and empty UA", () => {
    expect(isCrawlerUserAgent("Mozilla/5.0 (Macintosh) Chrome/120")).toBe(false);
    expect(isCrawlerUserAgent(null)).toBe(false);
  });
});

describe("isOgSharePath / shouldServeOgCard (Caddy routing parity)", () => {
  test("recognizes the four share path shapes and rejects others", () => {
    expect(isOgSharePath("/tasks/abc")).toBe(true);
    expect(isOgSharePath("/projects/abc")).toBe(true);
    expect(isOgSharePath("/showcase/abc")).toBe(true);
    expect(isOgSharePath("/share/agent/s/preview")).toBe(true);
    expect(isOgSharePath("/settings")).toBe(false);
    expect(isOgSharePath("/api/tasks/abc")).toBe(false);
  });

  test("serves the card only for a crawler on a share path", () => {
    expect(shouldServeOgCard("/tasks/abc", "Twitterbot/1.0")).toBe(true);
    expect(shouldServeOgCard("/tasks/abc", "Mozilla/5.0 Chrome")).toBe(false);
    expect(shouldServeOgCard("/settings", "Twitterbot/1.0")).toBe(false);
  });
});

describe("createOgRouteHandler", () => {
  test("returns text/html with a body for GET and no body for HEAD", async () => {
    const handler = createOgRouteHandler(deps());
    const get = await handler(new Request("https://studio.example.test/og/tasks/x"), {
      params: {},
      pathname: "/og/tasks/x",
    });
    expect(get.headers.get("content-type")).toContain("text/html");
    expect(await get.text()).toContain("og:image");

    const head = await handler(new Request("https://studio.example.test/og/tasks/x", { method: "HEAD" }), {
      params: {},
      pathname: "/og/tasks/x",
    });
    expect(await head.text()).toBe("");
  });
});
