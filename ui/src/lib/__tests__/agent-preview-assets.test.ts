import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import {
  injectAgentPreviewWorkspaceFonts,
  isStudioCredentialParameter,
  loadPreparedAgentPreviewDocument,
  loadPreparedAgentPreviewHtml,
  PREVIEW_ASSET_MAX_INLINE_BYTES,
  PREVIEW_RESOURCE_BUDGET,
  prepareAgentPreviewAssets,
} from "../agent-preview-assets";
import { buildAssetInlineConfig, resolvePreviewAssetUrl } from "../agent-preview-resource-policy";

const originalDOMParser = globalThis.DOMParser;
const originalFetch = globalThis.fetch;
const privateRoot = "http://localhost:3200/api/agent/sessions/session-1/files/";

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

describe("default preview asset fetcher", () => {
  it("calls the platform fetch with the global receiver", async () => {
    let receiver: unknown;
    globalThis.fetch = function (this: unknown) {
      receiver = this;
      return Promise.resolve(new Response("ok"));
    } as typeof fetch;
    const cfg = buildAssetInlineConfig({});

    await cfg.fetcher(`${privateRoot}index.html`);
    cfg.budget.dispose();

    expect(receiver).toBe(globalThis);
  });
});

function expectParentCredentialFreeSrcDoc(html: string, parentToken: string): void {
  expect(html).not.toContain(parentToken);
  expect(html).not.toContain(privateRoot);
}

describe("isStudioCredentialParameter", () => {
  it("owns every normalized Studio credential alias without matching ordinary cache keys", () => {
    for (const key of [
      "access_token",
      "TOKEN",
      "capability",
      "bearer",
      "Authorization",
      "auth",
      "auth-token",
      "bearer.token",
      "credential",
      "credentials",
      " access [ token ] ",
    ]) {
      expect(isStudioCredentialParameter(key)).toBe(true);
    }
    expect(isStudioCredentialParameter("k")).toBe(false);
    expect(isStudioCredentialParameter("presentation_token_label")).toBe(false);
  });
});

describe("resolvePreviewAssetUrl", () => {
  it("resolves only same-session assets and strips hostile credential parameters", () => {
    const preview = `${privateRoot}slides/one/index.html?access_token=secret&capability=also-secret`;
    expect(resolvePreviewAssetUrl("images/hero.png?access_token=hostile", preview)).toBe(
      `${privateRoot}slides/one/images/hero.png`,
    );
    expect(resolvePreviewAssetUrl("https://cdn.example.com/hero.png", preview)).toBeNull();
    expect(resolvePreviewAssetUrl("../sibling.png", preview)).toBe(`${privateRoot}slides/sibling.png`);
    expect(resolvePreviewAssetUrl("data:image/png;base64,ok", preview)).toBeNull();
    expect(resolvePreviewAssetUrl("images/hero one.png?access%5Btoken%5D=hostile", preview)).toBe(
      `${privateRoot}slides/one/images/hero%20one.png`,
    );
    expect(resolvePreviewAssetUrl("%252e%252e%252fsecret.png", preview)).toBeNull();
  });
});

describe("prepareAgentPreviewAssets root paths", () => {
  const page = `${privateRoot}dist/blog/index.html`;
  const files: Record<string, Response | (() => Response)> = {
    "dist/static/site.css": () =>
      new Response("h1{color:teal}body{background:url(/images/bg.png)}", { headers: { "content-type": "text/css" } }),
    "dist/images/logo.png": () =>
      new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }),
    "dist/images/bg.png": () =>
      new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }),
    "dist/images/logo@2x.png": () =>
      new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }),
    "dist/blog/index.html": () =>
      new Response(
        `<!doctype html><html><head><link rel="stylesheet" href="/static/site.css"></head>
          <body><img src="/images/logo.png" srcset="/images/logo@2x.png 2x" alt="logo"></body></html>`,
        { headers: { "content-type": "text/html" } },
      ),
    "dist/gallery/index.html": () =>
      new Response(
        `<!doctype html><html><head></head>
          <body><picture><source srcset="/images/logo@2x.png 2x"><img alt="logo"></picture></body></html>`,
        { headers: { "content-type": "text/html" } },
      ),
  };
  function siteFetcher(requested: string[]) {
    return async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      const path = url.startsWith(privateRoot) ? url.slice(privateRoot.length) : null;
      const file = path === null ? undefined : files[path];
      return typeof file === "function" ? file() : new Response(null, { status: 404 });
    };
  }

  it("keeps only the path of a link to another project page, so a token in its query never reaches the frame", async () => {
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><body><a href="../other/page.html?access_token=fixture-query-secret#top">Other</a></body></html>`,
      page,
      { fetcher: async () => new Response(null, { status: 404 }) },
    );

    expect(result.status).toBe("ready");
    const html = result.status === "ready" ? result.html : "";
    expect(html).toContain('data-somic-link-ref="../other/page.html"');
    expect(html).not.toContain("fixture-query-secret");
  });

  it("serves a root path from the nearest folder above the page that holds it, as the published site does", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><link rel="stylesheet" href="/static/site.css"></head>
        <body><h1>Site</h1><img src="/images/logo.png" alt="logo"></body></html>`,
      page,
      { fetcher: siteFetcher(requested) },
    );

    expect(result.status).toBe("ready");
    const html = result.status === "ready" ? result.html : "";
    expect(html).toContain("color:teal");
    expect(html).not.toContain('href="/static/site.css"');
    expect(html).toContain("data:image/png");
    expect(html).not.toContain('src="/images/logo.png"');
    expect(requested.every((url) => url.startsWith(privateRoot))).toBe(true);
    // Lookups at blog/ (miss) and dist/ (hit), then the stylesheet itself.
    expect(requested.filter((url) => url.endsWith("site.css"))).toEqual([
      `${privateRoot}dist/blog/static/site.css`,
      `${privateRoot}dist/static/site.css`,
      `${privateRoot}dist/static/site.css`,
    ]);
  });

  it("serves a root-path srcset candidate from the site root", async () => {
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><link rel="stylesheet" href="/static/site.css"></head>
        <body><img src="/images/logo.png" srcset="/images/logo@2x.png 2x" alt="logo"></body></html>`,
      page,
      { fetcher: siteFetcher([]) },
    );

    const html = result.status === "ready" ? result.html : "";
    expect(html).toContain('srcset="data:image/png');
    expect(html).not.toContain("logo@2x.png");
  });

  it("defers a root-path srcset candidate as a lazy asset from the site root", async () => {
    const document = await loadPreparedAgentPreviewDocument(page, { fetcher: siteFetcher([]) });

    const urls = Array.from(document.lazyAssets.values(), (asset) => asset.url);
    expect(urls).toContain(`${privateRoot}dist/images/logo@2x.png`);
    expect(document.html).not.toContain("logo@2x.png");
  });

  it("finds the site root from a root-path srcset when the page has no other root path", async () => {
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head></head>
        <body><picture><source srcset="/images/logo@2x.png 2x"><img alt="logo"></picture></body></html>`,
      `${privateRoot}dist/gallery/index.html`,
      { fetcher: siteFetcher([]) },
    );

    const html = result.status === "ready" ? result.html : "";
    expect(html).toContain('srcset="data:image/png');
    expect(html).not.toContain("logo@2x.png");
  });

  it("defers a srcset-only root path as a lazy asset from the site root", async () => {
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}dist/gallery/index.html`, {
      fetcher: siteFetcher([]),
    });

    const urls = Array.from(document.lazyAssets.values(), (asset) => asset.url);
    expect(urls).toContain(`${privateRoot}dist/images/logo@2x.png`);
    expect(document.html).not.toContain("logo@2x.png");
  });

  it("never reaches above the chat's files, even through dot segments", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><link rel="stylesheet" href="/static/site.css">
        <link rel="stylesheet" href="/../../../../other-session/files/secret.css"></head><body>ok</body></html>`,
      page,
      { fetcher: siteFetcher(requested) },
    );

    expect(result.status).toBe("ready");
    expect(requested.some((url) => url.includes("secret.css"))).toBe(false);
    expect(requested.every((url) => url.startsWith(privateRoot))).toBe(true);
  });

  it("leaves a page with no file behind its root paths as it was", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><link rel="stylesheet" href="/missing/site.css"></head><body>ok</body></html>`,
      page,
      { fetcher: siteFetcher(requested) },
    );

    expect(result.status).toBe("ready");
    expect(result.status === "ready" ? result.html : "").toContain("ok");
    expect(requested.filter((url) => url.endsWith("site.css"))).toHaveLength(3);
  });

  it("does not spend the page's asset budget on folders that miss", async () => {
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><link rel="stylesheet" href="/static/site.css"></head>
        <body><img src="/images/logo.png" alt="logo"></body></html>`,
      `${privateRoot}dist/a/b/c/index.html`,
      // Three misses (c/, b/, a/) before the hit at dist/, against a budget of
      // exactly the three assets the page uses: stylesheet, its background, logo.
      { fetcher: siteFetcher([]), resourceBudget: { maxAssetCount: 3 } },
    );

    expect(result.status).toBe("ready");
    const html = result.status === "ready" ? result.html : "";
    expect(html).toContain("color:teal");
    expect(html).not.toContain('src="/images/logo.png"');
    expect(html).toContain("data:image/png");
  });

  it("keeps a page nested deeper than the asset budget whose root-path file is missing", async () => {
    const deep = Array.from({ length: PREVIEW_RESOURCE_BUDGET.maxAssetCount + 5 }, (_, i) => `d${i}`).join("/");
    const pageCss = `${privateRoot}${deep}/page.css`;
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><link rel="stylesheet" href="/missing/site.css">
        <link rel="stylesheet" href="page.css"></head><body>deep page</body></html>`,
      `${privateRoot}${deep}/index.html`,
      {
        fetcher: async (input: RequestInfo | URL) =>
          String(input) === pageCss
            ? new Response("p{color:navy}", { headers: { "content-type": "text/css" } })
            : new Response(null, { status: 404 }),
      },
    );

    expect(result.status).toBe("ready");
    const html = result.status === "ready" ? result.html : "";
    expect(html).toContain("deep page");
    expect(html).toContain("color:navy");
  });

  // A built site's own scripts: a root-path script stays unloaded, as it always
  // was, so a script the preview cannot carry never blanks the styled page.
  const css = () => new Response("h1{color:teal}", { headers: { "content-type": "text/css" } });
  const js =
    (bytes = 32) =>
    () =>
      new Response("x".repeat(bytes), { headers: { "content-type": "text/javascript" } });
  const tooLarge = PREVIEW_RESOURCE_BUDGET.maxFetchedBytes + 1;
  function builtSite(files: Record<string, () => Response>, requested: string[]) {
    return async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      const file = url.startsWith(`${privateRoot}dist/`) ? files[url.slice(`${privateRoot}dist/`.length)] : undefined;
      return file ? file() : new Response(null, { status: 404 });
    };
  }
  async function prepareBuiltPage(head: string, files: Record<string, () => Response>) {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head>${head}</head><body><h1>Built</h1></body></html>`,
      `${privateRoot}dist/index.html`,
      { fetcher: builtSite(files, requested) },
    );
    return { status: result.status, html: result.status === "ready" ? result.html : "", requested };
  }

  it("never requests a too-large root-path script and keeps the page styled", async () => {
    // The shape a Vite build emits: the entry script comes before the stylesheet.
    const page = `<!doctype html><html><head><script type="module" crossorigin src="/assets/index.js"></script>
        <link rel="stylesheet" crossorigin href="/assets/index.css"><script src="theme.js"></script></head>
        <body><h1>Built</h1></body></html>`;
    const files = {
      "index.html": () => new Response(page, { headers: { "content-type": "text/html" } }),
      "assets/index.js": js(tooLarge),
      "assets/index.css": css,
      "theme.js": () => new Response("window.theme='dark'", { headers: { "content-type": "text/javascript" } }),
    };
    const requested: string[] = [];
    const prepared = await loadPreparedAgentPreviewDocument(`${privateRoot}dist/index.html`, {
      fetcher: builtSite(files, requested),
    });

    expect(prepared.html).toContain("Built");
    expect(prepared.html).toContain("color:teal");
    expect(prepared.html).toContain("window.theme='dark'");
    // The site root is found by the stylesheet; the root-path script is never asked for.
    expect(requested.some((url) => url.endsWith("index.js"))).toBe(false);
  });

  it("keeps the page styled when a root-path script is missing", async () => {
    const { status, html, requested } = await prepareBuiltPage(
      `<link rel="stylesheet" href="/assets/index.css"><script src="/assets/missing.js"></script>`,
      { "assets/index.css": css },
    );

    expect(status).toBe("ready");
    expect(html).toContain("color:teal");
    expect(requested.some((url) => url.endsWith("missing.js"))).toBe(false);
  });

  it("keeps the page styled when a root-path script is too large to inline", async () => {
    const { status, html } = await prepareBuiltPage(
      `<link rel="stylesheet" href="/assets/index.css"><script type="module" src="/assets/big.js"></script>`,
      { "assets/index.css": css, "assets/big.js": js(tooLarge) },
    );

    expect(status).toBe("ready");
    expect(html).toContain("color:teal");
  });

  it("keeps the page styled when the site splits its scripts into more chunks than the asset budget", async () => {
    const chunks = Array.from({ length: PREVIEW_RESOURCE_BUDGET.maxAssetCount + 1 }, (_, i) => `assets/chunk-${i}.js`);
    const { status, html, requested } = await prepareBuiltPage(
      `<link rel="stylesheet" href="/assets/index.css">${chunks.map((chunk) => `<script src="/${chunk}" async></script>`).join("")}`,
      { "assets/index.css": css, ...Object.fromEntries(chunks.map((chunk) => [chunk, js()])) },
    );

    expect(status).toBe("ready");
    expect(html).toContain("color:teal");
    expect(requested.some((url) => url.includes("chunk-"))).toBe(false);
  });
});

describe("prepareAgentPreviewAssets", () => {
  it("defers private media as opaque lazy IDs without leaking URLs, credentials, or about:blank", async () => {
    const token = "parent-secret-lazy";
    const root = `${privateRoot}index.html?access_token=hostile`;
    const document = await loadPreparedAgentPreviewDocument(root, {
      fetchInit: { headers: { Authorization: `Bearer ${token}` } },
      fetcher: async (input) => {
        const url = String(input);
        const pathname = new URL(url).pathname;
        if (pathname.endsWith("fonts.css")) return new Response(null, { status: 404 });
        if (!pathname.endsWith("index.html")) throw new Error(`unexpected eager media fetch: ${url}`);
        return new Response(
          `<!doctype html><html><head><style>.hero{background:url("images/bg.png")}</style></head><body>
            <img src="images/one.png" srcset="images/one.png 1x, images/two.png 2x">
            <video src="media/hero.mp4" poster="images/poster.png"></video>
          </body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });

    expect(document.lazyAssets.size).toBe(5);
    expect(document.html).toContain("data-somic-preview-lazy-src=");
    expect(document.html).toContain("data-somic-preview-lazy-srcset=");
    expect(document.html).toContain("somic-lazy-asset:asset-");
    expect(document.html).not.toContain("about:blank");
    expectParentCredentialFreeSrcDoc(document.html, token);
    for (const asset of document.lazyAssets.values()) {
      expect(asset.url).toStartWith(privateRoot);
      expect(asset.url).not.toContain("access_token");
    }
  });

  it("keeps a linked stylesheet's fonts as lazy assets instead of blanking them", async () => {
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}site/index.html`, {
      fetcher: async (input) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname.endsWith("site/style.css")) {
          return new Response(
            "@font-face{font-family:Switzer;src:url('./assets/Switzer.woff2?v=2') format('woff2')}body{font-family:Switzer}",
            { headers: { "content-type": "text/css" } },
          );
        }
        if (pathname.endsWith("index.html")) {
          return new Response(
            `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>Hi</body></html>`,
            {
              headers: { "content-type": "text/html" },
            },
          );
        }
        return new Response(null, { status: 404 });
      },
    });

    expect(document.html).not.toContain("about:blank");
    expect(document.html).toContain('url("somic-lazy-asset:asset-1")');
    expect([...document.lazyAssets.values()]).toEqual([
      { url: `${privateRoot}site/assets/Switzer.woff2?v=2`, kind: "style" },
    ]);
  });

  it("still inlines a page style that carries the stylesheet marker itself", async () => {
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}index.html`, {
      fetcher: async (input) =>
        new URL(String(input)).pathname.endsWith("index.html")
          ? new Response(
              `<!doctype html><html><head><style data-somic-preview-asset-url="x">.a{background:url("images/bg.png")}</style></head><body></body></html>`,
              { headers: { "content-type": "text/html" } },
            )
          : new Response(null, { status: 404 }),
    });

    expect(document.html).toContain('url("somic-lazy-asset:asset-1")');
    expect(document.html).not.toContain("data-somic-preview-asset-url");
  });

  it("still inlines a sprite style that carries the stylesheet marker", async () => {
    const sprite =
      '<svg xmlns="http://www.w3.org/2000/svg"><style data-somic-preview-asset-url="x">.a{fill:url("images/bg.png")}</style><symbol id="logo"><path d="M0 0h1v1z"/></symbol></svg>';
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}index.html`, {
      fetcher: async (input) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname.endsWith("index.html")) {
          return new Response(
            `<!doctype html><html><head></head><body><svg><use href="icons.svg#logo"/></svg></body></html>`,
            { headers: { "content-type": "text/html" } },
          );
        }
        if (pathname.endsWith("icons.svg"))
          return new Response(sprite, { headers: { "content-type": "image/svg+xml" } });
        return new Response(null, { status: 404 });
      },
    });

    expect(document.html).toContain('url("somic-lazy-asset:asset-1")');
    expect(document.html).not.toContain("images/bg.png");
    expect(document.html).not.toContain("data-somic-preview-asset-url");
  });

  it("keeps the lazy manifest inside the reviewed asset-count bound by degrading the overflow", async () => {
    const images = Array.from(
      { length: PREVIEW_RESOURCE_BUDGET.maxAssetCount + 1 },
      (_, index) => `<img src="images/${index}.png">`,
    ).join("");
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}index.html`, {
      fetcher: async () => new Response(`<!doctype html><html><body>${images}</body></html>`),
    });

    expect(document.lazyAssets.size).toBe(PREVIEW_RESOURCE_BUDGET.maxAssetCount);
    expect(document.html).toContain('src="about:blank"');
    expect(document.html).toContain("resource_budget_exhausted");
    expect(document.html).toContain(
      `data-somic-preview-lazy-src="asset-${PREVIEW_RESOURCE_BUDGET.maxAssetCount}"><img src="about:blank">`,
    );
  });

  it("degrades a srcset candidate and a CSS url past the full lazy manifest", async () => {
    // The CSS pass runs before the element pass, so CSS backgrounds fill the
    // manifest first; the 65th background and the later srcset both overflow.
    const backgrounds = Array.from(
      { length: PREVIEW_RESOURCE_BUDGET.maxAssetCount + 1 },
      (_, index) =>
        `<div style="background:url(images/${index === PREVIEW_RESOURCE_BUDGET.maxAssetCount ? "overflow-bg" : index}.png)"></div>`,
    ).join("");
    const body = `${backgrounds}<img srcset="images/overflow-1x.png 1x">`;
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}index.html`, {
      fetcher: async () => new Response(`<!doctype html><html><body>${body}</body></html>`),
    });

    expect(document.lazyAssets.size).toBe(PREVIEW_RESOURCE_BUDGET.maxAssetCount);
    expect(document.html).toContain(
      "{&quot;reference&quot;:&quot;about:blank&quot;,&quot;descriptor&quot;:&quot;1x&quot;}",
    );
    expect(document.html).toContain("background:url(&quot;about:blank&quot;)");
    expect(document.html).toContain("resource_budget_exhausted");
    expect(document.html.split("<body>").at(-1)).not.toContain("overflow-");
  });

  it("inlines every private image, srcset, CSS, script, and media byte through parent auth", async () => {
    const fetched: Array<{ url: string; init: RequestInit | undefined }> = [];
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head>
        <base href="${privateRoot}evil/?access_token=leak">
        <link rel="stylesheet" href="styles/site.css?access_token=leak">
        <script src="scripts/app.js?access_token=leak"></script>
        <style>.badge{background:url('images/inline.png?access_token=leak')}@font-face{src:url(fonts/brand.woff2)}</style>
      </head><body>
        <img src="images/hero.png?access_token=leak" srcset="images/hero.png 1x, images/hero-2x.png 2x">
        <video src="media/hero.mp4" poster="images/poster.png"><source src="media/fallback.webm"></video>
        <audio src="media/audio.mp3"><source src="media/audio.ogg"></audio>
        <a href="https://public.example/file.css?access_token=hostile">Public link</a>
      </body></html>`,
      `${privateRoot}index.html?access_token=parent-secret`,
      {
        fetchInit: { credentials: "include", headers: { Authorization: "Bearer parent-secret" } },
        fetcher: async (input, init) => {
          const url = String(input);
          fetched.push({ url, init });
          if (url.endsWith("site.css")) {
            return new Response('.hero{background:url("../images/css-bg.png?access_token=leak")}');
          }
          if (url.endsWith("app.js")) return new Response("window.previewReady = true;");
          const type = url.endsWith(".woff2") ? "font/woff2" : url.endsWith(".mp4") ? "video/mp4" : "image/png";
          return new Response(new Blob([url], { type }));
        },
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(fetched).not.toHaveLength(0);
    expect(fetched.every(({ url }) => url.startsWith(privateRoot) && !url.includes("access_token"))).toBe(true);
    expect(fetched.every(({ init }) => init?.credentials === "include")).toBe(true);
    expect(
      fetched.every(
        ({ init }) => (init?.headers as Record<string, string> | undefined)?.Authorization === "Bearer parent-secret",
      ),
    ).toBe(true);
    expect(result.html).toContain("data:image/png;base64,");
    expect(result.html).toContain("data:video/mp4;base64,");
    expect(result.html).toContain("<script>window.previewReady = true;</script>");
    expect(result.html).toContain('href="https://public.example/file.css?access_token=hostile"');
    expectParentCredentialFreeSrcDoc(result.html, "parent-secret");
  });

  it("keeps realistic artifact metadata and generic copy intact while neutralizing private navigation contexts", async () => {
    const parentToken = "actual-parent-token-9dba";
    const result = await prepareAgentPreviewAssets(
      `<!doctype html><html><head><script>const labels = ["Authorization", "Bearer", "access_token"];</script></head>
      <body class="landing Authorization" id="access_token" data-preview-state="Bearer" title="Authorization">
        <main aria-label="Bearer access_token"><h1>Authorization Bearer access_token</h1></main>
        <a id="details" href="#details" aria-describedby="access_token">Details</a>
        <a href="pages/private.html?access_token=hostile">Private navigation</a>
        <a href="javascript:alert('x')">Unsafe script URL</a>
        <a href="https://public.example/docs?access_token=hostile">Public URL</a>
        <form action="forms/submit?access_token=hostile"><button formaction="forms/override?access_token=hostile">Send</button></form>
        <iframe src="frames/private.html?access_token=hostile"></iframe>
        <iframe srcdoc="&lt;img src='images/private.png?access_token=hostile'&gt;"></iframe>
        <object data="objects/private.pdf?access_token=hostile"></object>
        <img src="data:image/png;base64,AAAA"><img src="blob:https://studio.test/old-preview">
      </body></html>`,
      `${privateRoot}index.html?access_token=hostile`,
      { fetchInit: { headers: { Authorization: `Bearer ${parentToken}` } } },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('class="landing Authorization"');
    expect(result.html).toContain('id="access_token"');
    expect(result.html).toContain('data-preview-state="Bearer"');
    expect(result.html).toContain('aria-label="Bearer access_token"');
    expect(result.html).toContain('const labels = ["Authorization", "Bearer", "access_token"]');
    expect(result.html).toContain('href="#details"');
    expect(result.html).toContain('href="#"');
    expect(result.html).toContain('href="https://public.example/docs?access_token=hostile"');
    expect(result.html).toContain('action="about:blank"');
    expect(result.html).toContain('formaction="about:blank"');
    expect(result.html).toContain('<iframe src="about:blank"></iframe>');
    expect(result.html).not.toContain("srcdoc=");
    expect(result.html).toContain('<object data="about:blank"></object>');
    expect(result.html).toContain('src="data:image/png;base64,AAAA"');
    expect(result.html).toContain('src="about:blank"');
    expect(result.html).not.toContain("javascript:");
    expectParentCredentialFreeSrcDoc(result.html, parentToken);
  });

  it("degrades unavailable visual assets without blanking the prepared document", async () => {
    const degraded = await prepareAgentPreviewAssets(
      '<main>Still visible</main><img src="images/missing.png">',
      `${privateRoot}index.html`,
      {
        fetcher: async () => new Response(null, { status: 404 }),
      },
    );
    expect(degraded.status).toBe("ready");
    if (degraded.status !== "ready") throw degraded.error;
    expect(degraded.html).toContain("Still visible");
    expect(degraded.html).toContain('data-somic-preview-degraded="true"');
    expect(degraded.html).not.toContain("missing.png");

    const oversized = await prepareAgentPreviewAssets('<video src="media/too-large.mp4">', `${privateRoot}index.html`, {
      maxInlineBytes: 10,
      fetcher: async () =>
        new Response(new Blob(["x".repeat(11)], { type: "video/mp4" }), { headers: { "content-length": "11" } }),
    });
    expect(oversized.status).toBe("ready");
    if (oversized.status !== "ready") throw oversized.error;
    expect(oversized.html).toContain('src="about:blank"');
    expect(oversized.html).toContain("media_unavailable");

    const timedOut = await prepareAgentPreviewAssets('<img src="images/slow.png">', `${privateRoot}index.html`, {
      assetTimeoutMs: 5,
      fetcher: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    expect(timedOut.status).toBe("ready");
    if (timedOut.status !== "ready") throw timedOut.error;
    expect(timedOut.html).toContain('src="about:blank"');
    expect(timedOut.html).toContain("media_unavailable");
  });

  it("removes an oversized private image before it enters srcDoc", async () => {
    const result = await prepareAgentPreviewAssets('<img src="images/huge.png">', `${privateRoot}index.html`, {
      fetcher: async () =>
        new Response(new Blob(["ok"], { type: "image/png" }), {
          headers: { "content-length": String(PREVIEW_ASSET_MAX_INLINE_BYTES + 1) },
        }),
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('src="about:blank"');
    expect(result.html).not.toContain(privateRoot);
  });

  it("opens a page whose script and stylesheet are each over the image cap, through the viewer's loader", async () => {
    const filler = "x".repeat(PREVIEW_ASSET_MAX_INLINE_BYTES + 1);
    const files: Record<string, string> = {
      "index.html":
        '<!doctype html><html><head><link rel="stylesheet" href="lab.css"></head><body><main>Avatar editor</main><script src="avatar-traced.js?v=9"></script></body></html>',
      "lab.css": `main{color:teal}/*${filler}*/`,
      "avatar-traced.js": `window.loaded=${JSON.stringify(filler)};`,
    };
    const document = await loadPreparedAgentPreviewDocument(`${privateRoot}index.html`, {
      fetcher: async (input) => {
        const name = new URL(String(input)).pathname.split("/").pop() ?? "";
        const body = files[name];
        return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
      },
    });

    expect(document.html).toContain("Avatar editor");
    expect(document.html).toContain("main{color:teal}");
    expect(document.html).toContain("window.loaded=");
    expect(document.html).not.toContain("script_unavailable");
  });

  it("scans a large data template with many interpolations without freezing", async () => {
    const template = `window.rows=\`${"$".concat("{a}-").repeat(60_000)}\`;`;
    const result = await prepareAgentPreviewAssets(
      '<html><head></head><body><script src="rows.js"></script></body></html>',
      `${privateRoot}index.html`,
      { fetcher: async () => new Response(template) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("window.rows=");
  });

  it("inlines a script larger than the image inline cap while the page stays within its budget", async () => {
    // A generated page's data bundle (avatar-traced.js was 5.3 MB) is text inlined
    // as-is, not a base64 image; only the page's total budget bounds it.
    const body = `window.loaded=${JSON.stringify("x".repeat(PREVIEW_ASSET_MAX_INLINE_BYTES + 1))};`;
    const result = await prepareAgentPreviewAssets(
      '<html><head></head><body><main>Avatar editor</main><script src="engine/avatar-traced.js?v=9"></script></body></html>',
      `${privateRoot}index.html`,
      {
        fetcher: async () =>
          new Response(body, {
            headers: { "content-length": String(body.length), "content-type": "application/javascript" },
          }),
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("window.loaded=");
    expect(result.html).not.toContain("avatar-traced.js");
  });

  it("still fails closed when a script alone exceeds the page's fetch budget", async () => {
    const result = await prepareAgentPreviewAssets(
      '<script src="scripts/huge.js"></script>',
      `${privateRoot}index.html`,
      {
        fetcher: async () =>
          new Response("ok", { headers: { "content-length": String(PREVIEW_RESOURCE_BUDGET.maxFetchedBytes + 1) } }),
      },
    );

    expect(result).toMatchObject({ status: "unavailable", error: { reason: "oversized" } });
  });

  it("keeps the data-URL cap on a module dependency, which is base64-encoded into each importer", async () => {
    const big = `export const data=${JSON.stringify("x".repeat(PREVIEW_ASSET_MAX_INLINE_BYTES + 1))};`;
    const result = await prepareAgentPreviewAssets(
      '<html><head></head><body><script type="module">import { data } from "./data.js"; import("./data.js");</script></body></html>',
      `${privateRoot}index.html`,
      { fetcher: async () => new Response(big, { headers: { "content-type": "text/javascript" } }) },
    );

    expect(result).toMatchObject({ status: "unavailable", error: { reason: "oversized" } });
  });

  it("keeps the image cap on a file the sprite pass already read as text", async () => {
    const sprite = `<svg xmlns="http://www.w3.org/2000/svg"><symbol id="a"><path d="${"M0 0".repeat(PREVIEW_ASSET_MAX_INLINE_BYTES / 4 + 1)}"/></symbol></svg>`;
    const result = await prepareAgentPreviewAssets(
      '<html><head></head><body><svg><use href="icons.svg#a"></use></svg><img src="icons.svg"></body></html>',
      `${privateRoot}index.html`,
      { fetcher: async () => new Response(sprite, { headers: { "content-type": "image/svg+xml" } }) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('id="a"');
    expect(result.html).toContain('src="about:blank"');
    expect(result.html).not.toContain("data:image/svg+xml");
  });

  it("still fails closed when an active private script times out", async () => {
    const result = await prepareAgentPreviewAssets(
      '<script src="scripts/slow.js"></script>',
      `${privateRoot}index.html`,
      {
        assetTimeoutMs: 5,
        fetcher: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      },
    );

    expect(result).toMatchObject({ status: "unavailable", error: { reason: "timeout" } });
  });

  it("finishes the credential-safety pass after optional media exhausts the document deadline", async () => {
    const html = await loadPreparedAgentPreviewHtml(`${privateRoot}index.html`, {
      // The optional fetch never resolves, so the document deadline is what ends
      // it. 5ms raced the scheduler: on a loaded CI runner even the already-
      // resolved mandatory fetch lost, and the wrong request was the one the
      // deadline cut. Scaled up together, keeping deadline < assetTimeout so the
      // deadline still fires first and this stays a deadline test.
      assetTimeoutMs: 2_000,
      resourceBudget: { deadlineMs: 200 },
      fetcher: (input, init) => {
        if (String(input).endsWith("index.html"))
          return Promise.resolve(new Response('<main>Safe content stays visible</main><video src="media/slow.webm">'));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      },
    });

    expect(html).toContain("Safe content stays visible");
    expect(html).toContain("media_unavailable");
    expect(html).not.toContain("slow.webm");
    expect(html).not.toContain(privateRoot);
  });

  it("prepares active scripts before a slow optional stylesheet consumes the deadline", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      '<!doctype html><html><head><link rel="stylesheet" href="styles/slow.css"><script src="scripts/app.js"></script></head><body>Visible</body></html>',
      `${privateRoot}index.html`,
      {
        assetTimeoutMs: 2_000,
        resourceBudget: { deadlineMs: 200 },
        fetcher: (input, init) => {
          requested.push(String(input));
          if (String(input).endsWith("app.js")) return Promise.resolve(new Response("window.previewReady = true;"));
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
        },
      },
    );

    expect(requested[0]).toEndWith("scripts/app.js");
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("window.previewReady = true;");
    expect(result.html).toContain("stylesheet_unavailable");
    expect(result.html).not.toContain("slow.css");
  });

  it("handles srcset and CSS grammar while rejecting normalized executable and preserving external protocol-relative references", async () => {
    const result = await prepareAgentPreviewAssets(
      `<html><head><link rel="stylesheet" href="site.css"></head><body><img srcset="data:image/png;base64,AAAA 1x, hero.png 2x"><a href="java\nscript:alert(1)">bad</a><img src="//studio.test/api/agent/sessions/session-1/files/private.png"></body></html>`,
      `${privateRoot}index.html`,
      {
        fetcher: async (input) =>
          String(input).endsWith("site.css")
            ? new Response('@import "theme.css"; .x{background:url(hero.png)}')
            : String(input).endsWith("theme.css")
              ? new Response(".theme{color:green}")
              : new Response(new Blob(["image"], { type: "image/png" })),
      },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("data:image/png;base64,AAAA 1x");
    expect(result.html).toContain("data:image/png;base64,");
    expect(result.html).toContain(".theme{color:green}");
    expect(result.html).toContain('href="#"');
    expect(result.html).toContain('src="http://studio.test/api/agent/sessions/session-1/files/private.png"');
    expect(result.html).not.toContain(privateRoot);
  });

  it("keeps benign data and external signed URLs while safely handling the loader matrix and raw-text payloads", async () => {
    const result = await prepareAgentPreviewAssets(
      `<html><head><script src="app.js"></script><style>.x{color:red}</style></head><body><input type="image" src="submit.png"><svg><image href="image.png"/><use href="#icon"/></svg><div data-chart-series="q1" aria-label="chart" class="canvas"></div><img src="https://cdn.example/x.png?signature=signed&expires=9"></body></html>`,
      `${privateRoot}index.html`,
      {
        fetcher: async (input) =>
          String(input).endsWith("app.js")
            ? new Response('const tag = "</script><img src=\\"x\\">";')
            : new Response(new Blob(["image"], { type: "image/png" })),
      },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain('data-chart-series="q1"');
    expect(result.html).toContain('aria-label="chart"');
    expect(result.html).toContain('class="canvas"');
    expect(result.html).toContain("\\x3C/script");
    expect(result.html).toContain("signature=signed&expires=9");
    expect(result.html).not.toContain('<script>const tag = "</script>');
  });

  it("inlines private module graphs and import maps without rejecting property names", async () => {
    const module = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">{"imports":{"lib":"./modules/lib%20one.js"}}</script><script type="module" src="app.js"></script><script>cfg.export = 1</script></head><body></body></html>',
      `${privateRoot}index.html`,
      {
        fetcher: async (input) => {
          const url = String(input);
          if (url.endsWith("app.js"))
            return new Response(
              'import value from "./dep.js"; import { lib } from "lib"; globalThis.answer = value + lib;',
            );
          if (url.endsWith("dep.js")) return new Response("export default 40;");
          if (url.endsWith("lib%20one.js")) return new Response("export const lib = 2;");
          return new Response(null, { status: 404 });
        },
      },
    );
    expect(module.status).toBe("ready");
    if (module.status !== "ready") throw module.error;
    expect(module.html).toContain("data:text/javascript");
    expect(module.html).toContain("cfg.export = 1");
    expect(module.html).not.toContain("dep.js");
    expect(module.html).not.toContain("lib%20one.js");
    expect(module.html).not.toContain("Authorization: Bearer");
  });

  it("rewrites encoded, spaced, and multiline module paths but rejects computed dynamic imports", async () => {
    const requested: string[] = [];
    const safe = await prepareAgentPreviewAssets(
      '<script type="module">import {\n value\n} from "./module one.js"; export { value as other } from "./module%20two.js";</script>',
      `${privateRoot}index.html`,
      {
        fetcher: async (input) => {
          requested.push(String(input));
          return new Response("export const value = 1;");
        },
      },
    );
    expect(safe.status).toBe("ready");
    expect(requested.sort()).toEqual([`${privateRoot}module%20one.js`, `${privateRoot}module%20two.js`]);

    const computed = await prepareAgentPreviewAssets(
      '<script type="module">const path = "./private.js"; import(path);</script>',
      `${privateRoot}index.html`,
    );
    expect(computed).toMatchObject({ status: "unavailable", error: { reason: "unsupported_dependency" } });
  });

  it("drops a private import-map scope with its hostile credential alias and keeps the page", async () => {
    const scoped = await prepareAgentPreviewAssets(
      `<html><body><h1>Visible</h1><script type="importmap">${JSON.stringify({
        scopes: { [`${privateRoot}modules/?access%5Btoken%5D=secret`]: { lib: "./lib.js" } },
      })}</script></body></html>`,
      `${privateRoot}index.html`,
    );
    expect(scoped.status).toBe("ready");
    if (scoped.status !== "ready") throw scoped.error;
    expect(scoped.html).toContain("Visible");
    expect(scoped.html).toContain('data-somic-preview-degraded="true"');
    expect(scoped.html).toContain("script_unavailable");
    expect(scoped.html).not.toContain("secret");
    expect(scoped.html).not.toContain(privateRoot);
  });

  it("degrades missing stylesheet, font, and media dependencies without retaining private references", async () => {
    const result = await prepareAgentPreviewAssets(
      '<html><head><link rel="stylesheet" href="missing.css"><style>@font-face{src:url(missing.woff2)}</style></head><body><h1>Visible</h1><video src="missing.mp4"></video></body></html>',
      `${privateRoot}index.html`,
      { fetcher: async () => new Response(null, { status: 404 }) },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Visible");
    expect(result.html).toContain('data-somic-preview-degraded="true"');
    expect(result.html).not.toContain("missing.css");
    expect(result.html).not.toContain("missing.woff2");
    expect(result.html).not.toContain("missing.mp4");
    expect(result.html).not.toContain("Authorization: Bearer");
  });

  it("degrades an asset reference the project resolver cannot match instead of blanking the page", async () => {
    // The live project preview: only `resolvePrivateAssetUrl` can answer, and a
    // page whose asset row is missing, renamed, or ambiguous gets `null` back.
    const projectPage = "http://localhost:3200/api/projects/project-1/files/file-page/content";
    const result = await prepareAgentPreviewAssets(
      '<html><head><link rel="stylesheet" href="styles/site.css"></head>' +
        '<body><h1>Give your Mac a fresh start</h1><img src="images/hero.png" alt="hero">' +
        "<style>.hero{background:url(images/bg.png)}</style></body></html>",
      projectPage,
      { resolvePrivateAssetUrl: () => null, fetcher: async () => new Response(null, { status: 404 }) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Give your Mac a fresh start");
    expect(result.html).toContain('data-somic-preview-degraded="true"');
    expect(result.html).toContain("media_unavailable");
    expect(result.html).toContain("stylesheet_unavailable");
    expect(result.html).not.toContain("images/hero.png");
    expect(result.html).not.toContain("images/bg.png");
    expect(result.html).not.toContain("styles/site.css");
  });

  it("carries a fragment-only SVG paint reference through untouched", async () => {
    const result = await prepareAgentPreviewAssets(
      '<html><body><svg><linearGradient id="grad"><stop offset="0"/></linearGradient>' +
        '<rect fill="url(#grad)" width="10" height="10"/></svg>' +
        "<style>.masked{clip-path:url(#grad)}</style></body></html>",
      `${privateRoot}index.html`,
      { fetcher: async () => new Response("PAGE-BYTES") },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    // Resolving `#grad` against the page URL used to inline the page itself as a
    // data URL, silently breaking every generated gradient, filter and mask.
    expect(result.html).toContain('fill="url(#grad)"');
    expect(result.html).toContain("clip-path:url(#grad)");
    expect(result.html).not.toContain("data:");
  });

  it("degrades optional media beyond the document resource budget instead of blanking the artifact", async () => {
    let fetches = 0;
    const images = Array.from({ length: 70 }, (_, index) => `<img src="image-${index}.png">`).join("");
    const result = await prepareAgentPreviewAssets(
      `<html><body><h1>Budgeted preview stays visible</h1>${images}</body></html>`,
      `${privateRoot}index.html`,
      {
        fetcher: async () => {
          fetches += 1;
          return new Response(new Blob(["image"], { type: "image/png" }));
        },
      },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(fetches).toBe(PREVIEW_RESOURCE_BUDGET.maxAssetCount);
    expect(result.html).toContain("Budgeted preview stays visible");
    expect(result.html).toContain("resource_budget_exhausted");
    expect(result.html).not.toContain(`${privateRoot}image-`);
  });

  it("degrades srcset candidates beyond the shared resource budget", async () => {
    let fetches = 0;
    const candidates = Array.from({ length: 70 }, (_, index) => `image-${index}.png ${index + 1}w`).join(", ");
    const result = await prepareAgentPreviewAssets(`<img srcset="${candidates}">`, `${privateRoot}index.html`, {
      fetcher: async () => {
        fetches += 1;
        return new Response(new Blob(["image"], { type: "image/png" }));
      },
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(fetches).toBe(PREVIEW_RESOURCE_BUDGET.maxAssetCount);
    expect(result.html).toContain("resource_budget_exhausted");
    expect(result.html).not.toContain(`${privateRoot}image-`);
  });

  it("drops a script whose dynamic module syntax hides in template interpolation, keeping the page", async () => {
    const interpolation = "$" + '{"}"; import("./private.js")}';
    const result = await prepareAgentPreviewAssets(
      `<html><body><h1>Visible</h1><script>const value = \`${interpolation}\`;</script></body></html>`,
      `${privateRoot}index.html`,
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Visible");
    expect(result.html).toContain('data-somic-preview-degraded="true"');
    expect(result.html).toContain("script_unavailable");
    expect(result.html).not.toContain("private.js");
  });

  it("inlines SVG presentation and feImage dependencies and preserves commas in signed srcset URLs", async () => {
    const result = await prepareAgentPreviewAssets(
      '<html><body><svg><defs><filter id="f"><feImage xlink:href="texture.png"/></filter></defs><rect filter="url(texture.png)"/></svg><img srcset="https://cdn.example/x.png?sig=a,b 1x, hero.png 2x"></body></html>',
      `${privateRoot}index.html`,
      { fetcher: async () => new Response(new Blob(["asset"], { type: "image/png" })) },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("https://cdn.example/x.png?sig=a,b 1x");
    expect(result.html).not.toContain("texture.png");
    expect(result.html).not.toContain("hero.png");
  });

  it("shares deterministic response, count, byte, deadline, and concurrency budgets across the document", async () => {
    const root = `${privateRoot}index.html`;
    let active = 0;
    let maximum = 0;
    const html = await loadPreparedAgentPreviewHtml(root, {
      resourceBudget: { maxConcurrentFetches: 1, maxAssetCount: 4, maxFetchedBytes: 1000 },
      fetcher: async (input) => {
        active += 1;
        maximum = Math.max(maximum, active);
        const value = String(input).endsWith("index.html") ? '<img src="a.png"><img src="b.png">' : "ok";
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(value));
              controller.close();
              active -= 1;
            },
          }),
        );
      },
    });
    expect(html).toContain("data:application/octet-stream;base64,");
    expect(maximum).toBe(1);
    await expect(loadPreparedAgentPreviewHtml(root, { resourceBudget: { deadlineMs: 0 } })).rejects.toMatchObject({
      reason: "timeout",
    });
    await expect(
      loadPreparedAgentPreviewHtml(root, {
        resourceBudget: { maxOriginalHtmlBytes: 1 },
        fetcher: async () => new Response("too large"),
      }),
    ).rejects.toMatchObject({ reason: "oversized" });
  });

  it("renders through a cyclic private stylesheet graph without refetching the same URL", async () => {
    let stylesheetFetches = 0;
    const result = await prepareAgentPreviewAssets(
      '<html><head><link rel="stylesheet" href="cycle.css"></head><body><h1>Visible</h1></body></html>',
      `${privateRoot}index.html`,
      {
        fetcher: async () => {
          stylesheetFetches += 1;
          return new Response('@import "cycle.css";');
        },
      },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(result.html).toContain("Visible");
    expect(result.html).toContain('data-somic-preview-degraded="true"');
    expect(result.html).not.toContain("cycle.css");
    expect(stylesheetFetches).toBe(1);
  });
});

describe("injectAgentPreviewWorkspaceFonts", () => {
  it("fetches workspace fonts with parent credentials and removes hostile token content", async () => {
    const fetched: Array<{ url: string; init: RequestInit | undefined }> = [];
    const html = await injectAgentPreviewWorkspaceFonts(
      "<html><head></head><body>Preview</body></html>",
      `${privateRoot}slides/one/index.html?access_token=leak`,
      {
        fetchInit: { credentials: "include", headers: { Authorization: "Bearer parent-secret" } },
        fetcher: async (input, init) => {
          fetched.push({ url: String(input), init });
          if (String(input).endsWith("brand.woff2")) {
            return new Response(new Blob(["font"], { type: "font/woff2" }));
          }
          return new Response('@font-face{src:url("brand.woff2?access_token=leak")}');
        },
      },
    );

    expect(fetched.map(({ url }) => url)).toEqual([`${privateRoot}fonts.css`, `${privateRoot}brand.woff2`]);
    expect(fetched.every(({ init }) => init?.credentials === "include")).toBe(true);
    expectParentCredentialFreeSrcDoc(html, "parent-secret");
    expect(html).toContain("data:font/");
  });
});

describe("import-map prefix keys", () => {
  const nycHtml =
    '<html><head><script type="importmap">{"imports":{"three":"./assets/three.module.js","three/addons/":"./assets/addons/"}}</script>' +
    '<script type="module" src="main.js"></script></head><body><h1>Otherwhere</h1></body></html>';

  function nycFetcher(requested: string[], missing = false) {
    return async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith("main.js"))
        return new Response(
          "import { Scene } from 'three';\nimport { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';\nglobalThis.ok = [Scene, GLTFLoader];",
        );
      if (url.endsWith("assets/three.module.js")) return new Response("export const Scene = 1;");
      if (url.endsWith("assets/addons/loaders/GLTFLoader.js"))
        // Reached only through the prefix, and importing back through the exact key.
        return missing
          ? new Response(null, { status: 404 })
          : new Response("import { Scene } from 'three';\nexport class GLTFLoader {}");
      // The real file route has no directory listing: 401 for a share visitor,
      // 404 for the owner. Either one used to take the whole document down.
      if (url.endsWith("assets/addons/")) return new Response(null, { status: 401 });
      return new Response(null, { status: 404 });
    };
  }

  it("resolves a trailing-slash prefix into exact entries instead of fetching the directory", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(nycHtml, `${privateRoot}nyc/index.html`, {
      fetcher: nycFetcher(requested),
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(requested.some((url) => url.endsWith("assets/addons/"))).toBe(false);
    expect(requested.some((url) => url.endsWith("assets/addons/loaders/GLTFLoader.js"))).toBe(true);
    const imports = JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(result.html)?.[1] ?? "{}").imports;
    // The prefix itself cannot be a data: URL base, so it leaves; the specifier
    // the graph imports through it arrives as its own inlined entry.
    expect(Object.keys(imports)).toEqual(["three", "three/addons/loaders/GLTFLoader.js"]);
    expect(imports["three/addons/loaders/GLTFLoader.js"]).toStartWith("data:text/javascript");
    expect(result.html).toContain("Otherwhere");
    expect(result.html).not.toContain('assets/addons/loaders/GLTFLoader.js"></script>');
  });

  it("still fails the document closed when a prefixed module is genuinely missing", async () => {
    const result = await prepareAgentPreviewAssets(nycHtml, `${privateRoot}nyc/index.html`, {
      fetcher: nycFetcher([], true),
    });

    // A reachable prefix with an unreachable target is a real failure: the page
    // must not render script-less and silently incomplete.
    expect(result).toMatchObject({ status: "unavailable", error: { reason: "not_found" } });
  });

  it("drops a prefix no module imports through without marking the page degraded", async () => {
    const result = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">{"imports":{"unused/":"./vendor/"}}</script>' +
        '<script type="module">globalThis.ok = 1;</script></head><body><h1>Plain</h1></body></html>',
      `${privateRoot}nyc/index.html`,
      { fetcher: async () => new Response(null, { status: 404 }) },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(result.html)?.[1] ?? "{}").imports).toEqual({});
    expect(result.html).not.toContain("data-somic-preview-degraded");
  });

  it("prefers an exact entry and the longest prefix, and expands a prefix inside a surviving scope", async () => {
    // A scope keyed by the private root is dropped by the pre-existing rule, so
    // the scope branch is exercised through an external scope instead.
    const scope = "https://cdn.example.com/";
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">' +
        JSON.stringify({
          imports: { "pkg/": "./short/", "pkg/deep/": "./long/", "pkg/deep/exact.js": "./exact.js" },
          scopes: { [scope]: { "vendor/": `${scope}vendor/` } },
        }) +
        '</script><script type="module">' +
        "import 'pkg/plain.js'; import 'pkg/deep/nested.js'; import 'pkg/deep/exact.js'; import 'vendor/in.js';" +
        "</script></head><body></body></html>",
      `${privateRoot}nyc/index.html`,
      {
        fetcher: async (input) => {
          requested.push(String(input).replace(`${privateRoot}nyc/`, ""));
          return new Response("export const value = 1;");
        },
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    const map = JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(result.html)?.[1] ?? "{}");
    expect(Object.keys(map.imports).sort()).toEqual(["pkg/deep/exact.js", "pkg/deep/nested.js", "pkg/plain.js"]);
    // ./long/ wins over ./short/ for pkg/deep/, and the exact key outranks both.
    expect(requested).toContain("long/nested.js");
    expect(requested).not.toContain("short/deep/nested.js");
    expect(requested).toContain("exact.js");
    expect(requested).toContain("short/plain.js");
    // The scoped prefix points outside the workspace, so it keeps its mapping:
    // nothing under it is inlined, and the browser resolves through it as before.
    expect(map.scopes[scope]).toEqual({ "vendor/": `${scope}vendor/` });
  });

  it("lets a longer external prefix win over a shorter workspace prefix", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">' +
        JSON.stringify({ imports: { "pkg/": "./local/", "pkg/deep/": "https://cdn.example.com/deep/" } }) +
        '</script><script type="module">import "pkg/deep/mod.js";</script></head><body></body></html>',
      `${privateRoot}nyc/index.html`,
      {
        fetcher: async (input) => {
          requested.push(String(input));
          return new Response("export const value = 1;");
        },
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    // Writing an exact entry from the shorter workspace rule would outrank the
    // longer CDN rule the browser is supposed to follow — and, when that
    // workspace file does not exist, take the whole document down with it.
    expect(requested.some((url) => url.includes("/local/deep/mod.js"))).toBe(false);
    expect(JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(result.html)?.[1] ?? "{}").imports).toEqual({
      "pkg/deep/": "https://cdn.example.com/deep/",
    });
  });

  it("drops an unused scoped workspace prefix instead of fetching through it", async () => {
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">' +
        JSON.stringify({
          imports: { "app/": "./src/" },
          // Applies only to importers whose own URL sits under the CDN, and the
          // modules this walk can see all become data: URLs, under no scope.
          scopes: { "https://cdn.example.com/": { "lib/": "./vendor/" } },
        }) +
        '</script><script type="module">import "app/main.js"; import "lib/missing.js";</script>' +
        "</head><body><h1>Visible</h1></body></html>",
      `${privateRoot}nyc/index.html`,
      {
        fetcher: async (input) => {
          requested.push(String(input).replace(privateRoot, ""));
          return String(input).includes("/src/")
            ? new Response("export const value = 1;")
            : new Response(null, { status: 404 });
        },
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    // Expanding a scoped prefix against the document-wide specifier set would
    // fetch a file nothing resolves through, and fail the page when it is missing.
    expect(requested).toEqual(["nyc/src/main.js"]);
    const map = JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(result.html)?.[1] ?? "{}");
    expect(Object.keys(map.imports)).toEqual(["app/main.js"]);
    expect(map.imports["app/main.js"]).toStartWith("data:text/javascript");
    expect(map.scopes["https://cdn.example.com/"]).toEqual({});
    expect(result.html).toContain("Visible");
  });

  it("reads independent modules of one graph level together, not one after another", async () => {
    let inFlight = 0;
    let peak = 0;
    const result = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">{"imports":{"lib/":"./vendor/"}}</script>' +
        '<script type="module">import "./a.js"; import "./b.js"; import "./c.js"; import "lib/d.js";</script>' +
        "</head><body></body></html>",
      `${privateRoot}nyc/index.html`,
      {
        fetcher: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight -= 1;
          return new Response("export const value = 1;");
        },
      },
    );

    expect(result.status).toBe("ready");
    // The walk runs inside the preview's shared deadline; serializing four
    // independent reads spends that deadline on waiting.
    expect(peak).toBeGreaterThan(1);
  });

  it("keeps a prefix that points outside the workspace, including for importers the walk never sees", async () => {
    const cdn = "https://cdn.example.com/three/";
    const requested: string[] = [];
    const result = await prepareAgentPreviewAssets(
      '<html><head><script type="importmap">' +
        JSON.stringify({ imports: { three: `${cdn}three.module.js`, "three/addons/": `${cdn}addons/` } }) +
        '</script><script type="module">import * as THREE from "three";</script></head><body></body></html>',
      `${privateRoot}nyc/index.html`,
      {
        fetcher: async (input) => {
          requested.push(String(input));
          return new Response("export const value = 1;");
        },
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    const imports = JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(result.html)?.[1] ?? "{}").imports;
    // A CDN module importing its own siblings (`three/addons/...`) is never
    // walked here, so the prefix must survive for that import to resolve at all.
    expect(imports).toEqual({ three: `${cdn}three.module.js`, "three/addons/": `${cdn}addons/` });
    expect(requested).toEqual([]);
    expect(result.html).not.toContain("data-somic-preview-degraded");
  });
});

describe("stylesheet retry on a transient failure", () => {
  const page = `<!doctype html><html><head><link rel="stylesheet" href="deck-tokens.css"></head><body><p>slide</p></body></html>`;

  it("issues a second fetch for the sheet and inlines it, rather than reusing the failed promise", async () => {
    let sheetAttempts = 0;
    const result = await prepareAgentPreviewAssets(page, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        const url = String(input);
        if (!url.includes("deck-tokens.css")) return new Response("", { status: 404 });
        sheetAttempts += 1;
        // First attempt fails the way a flaky network does; the second succeeds.
        if (sheetAttempts === 1) throw new TypeError("network error");
        return new Response(".slide{color:rebeccapurple}", { headers: { "content-type": "text/css" } });
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    // Two calls prove the retry issued a NEW request instead of awaiting the
    // rejected promise the resource cache had already stored for this URL.
    expect(sheetAttempts).toBe(2);
    expect(result.html).toContain("rebeccapurple");
    expect(result.html).not.toContain("somic-preview-degraded");
  });

  it("retries a sheet once per URL, however many references meet it after the retry failed too", async () => {
    const sheet = "@import url('deck-tokens.css');";
    const repeated = `<!doctype html><html><head><link rel="stylesheet" href="deck-tokens.css"><link rel="stylesheet" href="theme-a.css"><link rel="stylesheet" href="theme-b.css"></head><body><p>slide</p></body></html>`;
    let sheetAttempts = 0;
    const result = await prepareAgentPreviewAssets(repeated, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        const url = String(input);
        if (/theme-[ab]\.css/.test(url)) return new Response(sheet, { headers: { "content-type": "text/css" } });
        if (!url.includes("deck-tokens.css")) return new Response("", { status: 404 });
        sheetAttempts += 1;
        throw new TypeError("network error");
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    // One first attempt plus one retry. Before, every later `<link>` or
    // `@import` of the URL could replace the failed retry and fetch again.
    expect(sheetAttempts).toBe(2);
    expect(result.html).toContain("somic-preview-degraded");
  });

  it("does not retry a missing sheet, and still renders the document without it", async () => {
    let sheetAttempts = 0;
    const result = await prepareAgentPreviewAssets(page, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        if (!String(input).includes("deck-tokens.css")) return new Response("", { status: 404 });
        sheetAttempts += 1;
        return new Response("nope", { status: 404 });
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(sheetAttempts).toBe(1);
    expect(result.html).toContain("slide");
    expect(result.html).toContain("somic-preview-degraded");
  });
});

describe("stylesheet retry at the exact asset cap", () => {
  it("reuses the first attempt's asset allowance, so a retry at the cap does not fail the budget", async () => {
    // Exactly maxAssetCount stylesheets: the first attempts consume the whole
    // allowance. A retry that claimed a fresh slot would trip `claimAsset` and
    // abort the shared budget, taking every concurrent asset down with it.
    const cap = PREVIEW_RESOURCE_BUDGET.maxAssetCount;
    const links = Array.from(
      { length: cap },
      (_unused, index) => `<link rel="stylesheet" href="sheet-${index}.css">`,
    ).join("");
    const page = `<!doctype html><html><head>${links}</head><body><p>slide</p></body></html>`;

    let failedOnce = false;
    const result = await prepareAgentPreviewAssets(page, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        const url = String(input);
        // One sheet fails transiently on its first attempt; the rest succeed.
        if (url.includes("sheet-0.css") && !failedOnce) {
          failedOnce = true;
          throw new TypeError("network error");
        }
        return new Response(".x{color:teal}", { headers: { "content-type": "text/css" } });
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(failedOnce).toBe(true);
    // Every sheet inlined, including the one that needed a retry.
    expect(result.html).not.toContain("somic-preview-degraded");
    expect(result.html.match(/color:\s*teal/g)?.length).toBe(cap);
  });
});

describe("a permanently failed optional asset stays cached", () => {
  it("fetches a repeated broken image once, so repeat references cannot drain the shared budget", async () => {
    // The srcset pass runs after the element pass, so a URL referenced by both
    // is looked up twice. A 404 answers the same every time: it must stay in the
    // resource cache, or each repeat reference burns another assetCount slot and
    // starves unrelated assets — the very failure this PR set out to prevent.
    let brokenAttempts = 0;
    const page =
      `<!doctype html><html><head></head><body>` +
      `<img src="broken.png">` +
      `<img src="broken.png" srcset="broken.png 1x">` +
      `</body></html>`;

    const result = await prepareAgentPreviewAssets(page, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        if (String(input).includes("broken.png")) {
          brokenAttempts += 1;
          return new Response("gone", { status: 404 });
        }
        return new Response("", { status: 404 });
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(brokenAttempts).toBe(1);
  });
});

describe("a transiently failed optional asset stays cached", () => {
  it("fetches an image that failed in the element pass once, when the srcset pass meets it again", async () => {
    // Only the stylesheet retry may replace a failed cache entry. If any
    // transient failure were evicted, the srcset pass would miss the cache,
    // reserve a second shared asset slot and refetch the same image.
    let flakyAttempts = 0;
    const page =
      `<!doctype html><html><head></head><body>` +
      `<img src="flaky.png">` +
      `<img src="flaky.png" srcset="flaky.png 1x">` +
      `</body></html>`;

    const result = await prepareAgentPreviewAssets(page, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        if (String(input).includes("flaky.png")) {
          flakyAttempts += 1;
          throw new TypeError("network error");
        }
        return new Response("", { status: 404 });
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(flakyAttempts).toBe(1);
  });
});

describe("@import stylesheet retry on a transient failure", () => {
  it("retries an imported sheet that failed once, so the deck is not left unstyled", async () => {
    let themeAttempts = 0;
    const page = `<!doctype html><html><head><link rel="stylesheet" href="main.css"></head><body><p>slide</p></body></html>`;
    const result = await prepareAgentPreviewAssets(page, `${privateRoot}index.html`, {
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes("main.css"))
          return new Response(`@import "theme.css";\n.slide{margin:0}`, { headers: { "content-type": "text/css" } });
        if (url.includes("theme.css")) {
          themeAttempts += 1;
          if (themeAttempts === 1) throw new TypeError("network error");
          return new Response(".slide{color:rebeccapurple}", { headers: { "content-type": "text/css" } });
        }
        return new Response("", { status: 404 });
      },
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw result.error;
    expect(themeAttempts).toBe(2);
    expect(result.html).toContain("rebeccapurple");
    expect(result.html).not.toContain("somic-preview-degraded");
  });
});
