import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { loadPreparedPreviewHtml } from "../inlined-preview-html";

const originalDOMParser = globalThis.DOMParser;
const originalFetch = globalThis.fetch;
const root = "https://studio.test/api/agent/sessions/session-1/files/";

beforeEach(() => {
  (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
    LinkedomDOMParser as unknown as typeof DOMParser;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDOMParser) {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
  } else {
    delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
  }
});

describe("preview document preparation", () => {
  it("keeps URLs credential-free while the parent supplies auth for every private fetch", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("index.html")) {
        return new Response(
          '<html><head><link rel="stylesheet" href="site.css?access_token=hostile"></head><body><img src="hero.png?access_token=hostile"><script src="app.js"></script></body></html>',
        );
      }
      if (url.endsWith("site.css")) return new Response('.hero{background:url("background.png?access_token=hostile")}');
      if (url.endsWith("app.js")) return new Response("window.ready = true");
      if (url.endsWith("fonts.css")) return new Response("", { status: 404 });
      return new Response(new Blob(["asset"], { type: "image/png" }));
    }) as typeof fetch;

    const html = await loadPreparedPreviewHtml(`${root}index.html`, `${root}index.html`, {
      fetchInit: { credentials: "include", headers: { Authorization: "Bearer parent-token" } },
    });

    expect(requests).toHaveLength(6);
    expect(requests.every(({ url }) => url.startsWith(root) && !url.includes("access_token"))).toBe(true);
    expect(requests.every(({ init }) => init?.credentials === "include")).toBe(true);
    expect(
      requests.every(
        ({ init }) => (init?.headers as Record<string, string> | undefined)?.Authorization === "Bearer parent-token",
      ),
    ).toBe(true);
    expect(html).not.toContain("access_token");
    expect(html).not.toContain("Authorization");
    expect(html).not.toContain("Bearer");
    expect(html).not.toContain(root);
  });

  it("keeps the document visible when an optional private image is missing", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("index.html")) return new Response('<img src="missing.png?access_token=hostile">');
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const html = await loadPreparedPreviewHtml(`${root}index.html`, `${root}index.html`);
    expect(html).toContain('data-somic-preview-degraded="true"');
    expect(html).toContain('src="about:blank"');
    expect(html).not.toContain("missing.png");
  });
});
