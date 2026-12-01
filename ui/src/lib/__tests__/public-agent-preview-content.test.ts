import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { loadPublicAgentPreviewContent } from "../public-agent-preview-content";

const previewRoot = "https://studio.example/api/agent/sessions/session-1/files/";
const originalDOMParser = globalThis.DOMParser;

beforeEach(() => {
  (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
    LinkedomDOMParser as unknown as typeof DOMParser;
});

afterEach(() => {
  if (originalDOMParser) {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
  } else {
    delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
  }
});

describe("loadPublicAgentPreviewContent", () => {
  test("defers shared HTML media through the opaque lazy asset manifest", async () => {
    const requested: string[] = [];
    const content = await loadPublicAgentPreviewContent(`${previewRoot}index.html`, "index.html", {
      fetchInit: { headers: { Authorization: "Bearer viewer-token" } },
      fetcher: async (input) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith("fonts.css")) return new Response(null, { status: 404 });
        if (!url.endsWith("index.html")) throw new Error(`unexpected eager media fetch: ${url}`);
        return new Response('<!doctype html><html><body><img src="images/hero.png"></body></html>', {
          headers: { "content-type": "text/html" },
        });
      },
    });

    expect(content.kind).toBe("html");
    if (content.kind !== "html") throw new Error("expected HTML preview content");
    expect(content.html).toContain("data-somic-preview-lazy-src=");
    expect(content.html).not.toContain("about:blank");
    expect([...content.lazyAssets.values()]).toEqual([{ url: `${previewRoot}images/hero.png`, kind: "image" }]);
    expect(requested).toEqual([`${previewRoot}index.html`, `${previewRoot}fonts.css`]);
  });

  test.each([
    "ideas.md",
    "notes.markdown",
    "README.MD",
  ])('loads "%s" as Markdown instead of rejecting it as non-HTML', async (path) => {
    const requested: string[] = [];
    const content = await loadPublicAgentPreviewContent(`${previewRoot}${path}`, path, {
      fetchInit: { headers: { Authorization: "Bearer viewer-token" } },
      fetcher: async (input) => {
        requested.push(String(input));
        return new Response("# Product ideas\n\n- First", { headers: { "content-type": "text/markdown" } });
      },
    });

    expect(content).toEqual({ kind: "markdown", source: "# Product ideas\n\n- First" });
    expect(requested).toEqual([`${previewRoot}${path}`]);
  });

  test("keeps the shared preview byte bound for Markdown", async () => {
    await expect(
      loadPublicAgentPreviewContent(`${previewRoot}ideas.md`, "ideas.md", {
        resourceBudget: { maxOriginalHtmlBytes: 8 },
        fetcher: async () => new Response("0123456789"),
      }),
    ).rejects.toMatchObject({ reason: "oversized" });
  });
  test.each([
    ["videos/ledgerline-story-promo.mp4", "video"],
    ["images/Hero.PNG", "image"],
    ["docs/brief.pdf", "pdf"],
  ])('opens shared "%s" in the %s player after a cookie-only access check', async (path, mediaType) => {
    const requests: Array<{
      url: string;
      auth: string | null;
      credentials?: RequestCredentials;
      cache?: RequestCache;
    }> = [];
    const content = await loadPublicAgentPreviewContent(`${previewRoot}${path}`, path, {
      fetchInit: { credentials: "include", headers: { Authorization: "Bearer viewer-token" } },
      fetcher: async (input, init) => {
        requests.push({
          url: String(input),
          auth: new Headers(init?.headers).get("Authorization"),
          credentials: init?.credentials,
          cache: init?.cache,
        });
        return new Response("x");
      },
    });

    expect(content).toEqual({ kind: "media", mediaType });
    expect(requests).toEqual([{ url: `${previewRoot}${path}`, auth: null, credentials: "include", cache: "no-store" }]);
  });

  test.each([
    [401, "access_lost"],
    [403, "access_lost"],
    [404, "not_found"],
  ])("shows the sign-in or missing state, not a dead player, when the shared video answers %i", async (status, reason) => {
    await expect(
      loadPublicAgentPreviewContent(`${previewRoot}promo.mp4`, "promo.mp4", {
        fetcher: async () => new Response(null, { status }),
      }),
    ).rejects.toMatchObject({ reason });
  });

  test("reports an unreachable shared video as a connection problem", async () => {
    await expect(
      loadPublicAgentPreviewContent(`${previewRoot}promo.mp4`, "promo.mp4", {
        fetcher: async () => {
          throw new TypeError("Failed to fetch");
        },
      }),
    ).rejects.toMatchObject({ reason: "network" });
  });

  test("opens an empty shared video instead of reporting a connection problem", async () => {
    const content = await loadPublicAgentPreviewContent(`${previewRoot}empty.mp4`, "empty.mp4", {
      fetcher: async () => new Response(null, { status: 200 }),
    });
    expect(content).toEqual({ kind: "media", mediaType: "video" });
  });

  test("offers Retry instead of loading forever when the shared video check stalls", async () => {
    await expect(
      loadPublicAgentPreviewContent(`${previewRoot}promo.mp4`, "promo.mp4", {
        assetTimeoutMs: 10,
        fetcher: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      }),
    ).rejects.toMatchObject({ reason: "timeout" });
  });

  test("still refuses a file type the shared page cannot show", async () => {
    let fetched = false;
    await expect(
      loadPublicAgentPreviewContent(`${previewRoot}export.zip`, "export.zip", {
        fetcher: async () => {
          fetched = true;
          return new Response("x");
        },
      }),
    ).rejects.toMatchObject({ reason: "unsupported_dependency" });
    expect(fetched).toBe(false);
  });
});
