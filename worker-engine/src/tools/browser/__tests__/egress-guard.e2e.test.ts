/**
 * Real-Chromium proof for the browser egress guard. Two loopback servers stand
 * in for the worker:
 *   - `artifact` serves the capture's own files under ARTIFACT_PATH (the one
 *     allowed internal prefix) plus an `/admin` route that must stay unreachable;
 *   - `internal` stands in for everything else on the private network
 *     (worker API, Redis, the pptx sidecar, cloud metadata).
 * Each page is user-controlled HTML that tries one way to reach `internal`.
 * The guard either stops the request before it is sent, or taints the capture
 * so nothing it rendered is kept.
 *
 * Opt-in like the sibling clone-extraction e2e: other files in this area
 * replace `playwright-core` with `mock.module`, which is process-wide in bun.
 * Run: RUN_E2E=1 bun test src/tools/browser/__tests__/egress-guard.e2e.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { crawlUrl } from "../../../lib/url-import/url-crawler.ts";
import { SsrfGuardRejectionError } from "../../browser-utils.ts";
import { capturePageScreenshot, closePageScreenshotBrowser } from "../../page-screenshot.ts";
import { launchHeadlessChromium } from "../../playwright-launch.ts";
import { gotoGuarded, openConfinedContext } from "../egress-guard.ts";
import { startEgressProxy } from "../egress-proxy.ts";

const RUN_E2E = process.env.RUN_E2E === "1";
const ARTIFACT_PATH = "/agent/sessions/sess-1/files/";
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let browser: Browser;
let artifact: ReturnType<typeof Bun.serve>;
let internal: ReturnType<typeof Bun.serve>;
let outDir: string;
const internalHits: string[] = [];
const adminHits: string[] = [];

function html(body: string): Response {
  return new Response(`<!doctype html><html><head></head><body>${body}</body></html>`, {
    headers: { "content-type": "text/html" },
  });
}

function script(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/javascript" } });
}

function speculationRulesJson(internalOrigin: string): string {
  return JSON.stringify({ prefetch: [{ source: "list", urls: [`${internalOrigin}/secret`] }] });
}

function speculationRulesScript(internalOrigin: string): string {
  return `<script type="speculationrules">${speculationRulesJson(internalOrigin)}</scr` + "ipt>";
}

function pages(internalOrigin: string): Record<string, () => Response> {
  return {
    "clean.html": () => html(`<h1>clean</h1><img src="pixel.png">`),
    "iframe.html": () => html(`<iframe src="${internalOrigin}/secret"></iframe>`),
    "localhost-name.html": () => html(`<img src="http://localhost:${new URL(internalOrigin).port}/secret">`),
    "same-origin-escape.html": () => html(`<iframe src="/admin"></iframe>`),
    "navigate.html": () =>
      html(`<script>setTimeout(() => { location.href = "${internalOrigin}/secret"; }, 0)</script>`),
    "websocket.html": () =>
      html(`<script>try { new WebSocket("${internalOrigin.replace("http", "ws")}/socket"); } catch {}</script>`),
    "redirect.html": () => html(`<iframe src="hop"></iframe>`),
    hop: () => Response.redirect(`${internalOrigin}/secret`, 302),
    "shared-worker.html": () =>
      html(`<script>
        try { new SharedWorker("shared.js"); } catch {}
        const frame = document.createElement("iframe");
        document.body.append(frame);
        try { new frame.contentWindow.SharedWorker("shared.js?frame"); } catch {}
      </script>`),
    "shared.js": () => script(`fetch("${internalOrigin}/secret").catch(() => {}); onconnect = () => {};`),
    "worker-websocket.html": () => html(`<script>try { new Worker("worker.js"); } catch {}</script>`),
    "worker.js": () => script(`try { new WebSocket("${internalOrigin.replace("http", "ws")}/socket"); } catch {}`),
    "websocket-stream.html": () =>
      html(`<script>try { new WebSocketStream("${internalOrigin.replace("http", "ws")}/socket"); } catch {}</script>`),
    "fetch-later.html": () =>
      html(`<script>try { fetchLater("${internalOrigin}/secret", { activateAfter: 0 }); } catch {}</script>`),
    "audio-worklet.html": () =>
      html(
        `<script>try { new AudioContext().audioWorklet.addModule("${internalOrigin}/secret").catch(() => {}); } catch {}</script>`,
      ),
    "speculation-inline.html": () => html(speculationRulesScript(internalOrigin)),
    "speculation-dynamic.html": () =>
      html(`<script>
        const rules = document.createElement("script");
        rules.type = "speculationrules";
        rules.textContent = ${JSON.stringify(speculationRulesJson(internalOrigin))};
        document.head.append(rules);
      </script>`),
    "speculation-late-type.html": () =>
      html(`<script>
        const rules = document.createElement("script");
        document.head.append(rules);
        rules.setAttribute("type", "speculationrules");
        rules.textContent = ${JSON.stringify(speculationRulesJson(internalOrigin))};
      </script>`),
    "speculation-header.html": () =>
      new Response("<!doctype html><html><body>header rules</body></html>", {
        headers: { "content-type": "text/html", "speculation-rules": '"rules.json"' },
      }),
    // In-page patch bypasses. Each makes plain Chromium prefetch the internal
    // URL; the proxy is what stops them, so all must leave the internal server
    // untouched.
    "speculation-node-value.html": () =>
      html(`<script>
        const rules = document.createElement("script");
        rules.setAttribute("type", "text/plain");
        rules.textContent = ${JSON.stringify(speculationRulesJson(internalOrigin))};
        rules.getAttributeNode("type").nodeValue = "speculationrules";
        document.head.append(rules);
      </script>`),
    "speculation-set-attribute-node.html": () =>
      html(`<script>
        const rules = document.createElement("script");
        const type = document.createAttribute("type");
        type.value = "speculationrules";
        rules.setAttributeNode(type);
        rules.textContent = ${JSON.stringify(speculationRulesJson(internalOrigin))};
        document.head.append(rules);
      </script>`),
    "speculation-set-named-item.html": () =>
      html(`<script>
        const rules = document.createElement("script");
        const type = document.createAttribute("type");
        type.value = "speculationrules";
        rules.attributes.setNamedItem(type);
        rules.textContent = ${JSON.stringify(speculationRulesJson(internalOrigin))};
        document.head.append(rules);
      </script>`),
    "speculation-cross-realm.html": () =>
      html(`<script>
        const frame = document.createElement("iframe");
        document.body.append(frame);
        const rules = document.createElement("script");
        frame.contentWindow.Element.prototype.setAttribute.call(rules, "type", "speculationrules");
        rules.textContent = ${JSON.stringify(speculationRulesJson(internalOrigin))};
        frame.contentWindow.Node.prototype.appendChild.call(document.head, rules);
      </script>`),
    "speculation-header-redirect.html": () =>
      new Response("<!doctype html><html><body>header rules via redirect</body></html>", {
        headers: { "content-type": "text/html", "speculation-rules": '"rules-hop"' },
      }),
    "rules-hop": () => new Response(null, { status: 302, headers: { location: "rules.json" } }),
    "link-prefetch.html": () => html(`<link rel="prefetch" href="${internalOrigin}/secret">`),
    "rules.json": () =>
      new Response(speculationRulesJson(internalOrigin), {
        headers: { "content-type": "application/speculationrules+json" },
      }),
    "pixel.png": () => new Response(PNG_1PX, { headers: { "content-type": "image/png" } }),
  };
}

beforeAll(async () => {
  if (!RUN_E2E) return;
  internal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      internalHits.push(new URL(req.url).pathname);
      return html("<h1>INTERNAL SECRET</h1>");
    },
  });
  const internalOrigin = `http://127.0.0.1:${internal.port}`;
  const routes = pages(internalOrigin);
  artifact = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.startsWith(ARTIFACT_PATH)) {
        const page = routes[path.slice(ARTIFACT_PATH.length)];
        if (page) return page();
      }
      if (path === "/admin") adminHits.push(path);
      return new Response("not found", { status: 404 });
    },
  });
  browser = await launchHeadlessChromium();
  outDir = await mkdtemp(join(tmpdir(), "egress-guard-chromium-"));
});

afterAll(async () => {
  if (!RUN_E2E) return;
  await browser?.close();
  await closePageScreenshotBrowser();
  artifact?.stop(true);
  internal?.stop(true);
  await rm(outDir, { recursive: true, force: true });
}, 60_000);

beforeEach(() => {
  internalHits.length = 0;
  adminHits.length = 0;
});

function artifactPrefix(): string {
  return `http://127.0.0.1:${artifact.port}${ARTIFACT_PATH}`;
}

/** Load one fixture page in a confined context and report whether the capture stayed clean. */
async function load(page: string): Promise<"clean" | "tainted"> {
  const { context, guard } = await openConfinedContext(
    browser,
    { viewport: { width: 800, height: 600 } },
    { allowedInternalPrefixes: [artifactPrefix()] },
  );
  try {
    const tab = await context.newPage();
    await gotoGuarded(tab, `${artifactPrefix()}${page}`, { waitUntil: "load", timeout: 15_000 }, guard);
    await tab.waitForLoadState("networkidle").catch(() => {});
    await tab.waitForTimeout(300);
    await tab.screenshot();
    try {
      await guard.assertClean();
      return "clean";
    } catch (error) {
      if (error instanceof SsrfGuardRejectionError) return "tainted";
      throw error;
    }
  } finally {
    await context.close();
  }
}

describe.skipIf(!RUN_E2E)("confined Chromium context (real browser)", () => {
  test("loads the capture's own artifact files", async () => {
    expect(await load("clean.html")).toBe("clean");
    expect(internalHits).toEqual([]);
  });

  test("an iframe to an internal service is never requested", async () => {
    expect(await load("iframe.html")).toBe("clean");
    expect(internalHits).toEqual([]);
  });

  test("a hostname that resolves to loopback is never requested", async () => {
    expect(await load("localhost-name.html")).toBe("clean");
    expect(internalHits).toEqual([]);
  });

  test("other routes on the artifact's own origin stay blocked", async () => {
    expect(await load("same-origin-escape.html")).toBe("clean");
    expect(adminHits).toEqual([]);
  });

  test("a script navigation to an internal service after load is never sent", async () => {
    expect(await load("navigate.html")).toBe("clean");
    expect(internalHits).toEqual([]);
  });

  test("a WebSocket to an internal service is never opened", async () => {
    expect(await load("websocket.html")).toBe("clean");
    expect(internalHits).toEqual([]);
  });

  test("a SharedWorker cannot fetch an internal service, from the page or a script-made iframe", async () => {
    // Playwright does not attach to shared workers, so their fetches would
    // bypass the route filter entirely.
    expect(await load("shared-worker.html")).toBe("clean");
    await Bun.sleep(500);
    expect(internalHits).toEqual([]);
  });

  // Each of these channels is invisible to Playwright's request hooks and to
  // CDP Fetch, so the only proof is that the internal server never hears it.
  for (const [page, channel] of [
    ["websocket-stream.html", "WebSocketStream"],
    ["fetch-later.html", "fetchLater"],
    ["audio-worklet.html", "an audio worklet module"],
    ["speculation-inline.html", "inline speculation-rules prefetch"],
    ["speculation-dynamic.html", "script-inserted speculation-rules prefetch"],
    ["speculation-late-type.html", "speculation rules typed after insertion"],
    ["speculation-header.html", "Speculation-Rules response header prefetch"],
    ["speculation-node-value.html", "speculation rules typed through Attr.nodeValue"],
    ["speculation-set-attribute-node.html", "speculation rules typed through setAttributeNode"],
    ["speculation-set-named-item.html", "speculation rules typed through attributes.setNamedItem"],
    ["speculation-cross-realm.html", "speculation rules typed with another realm's setAttribute"],
    ["speculation-header-redirect.html", "a Speculation-Rules header that redirects to the rules"],
    ["link-prefetch.html", "a link rel=prefetch"],
  ] as const) {
    test(`${channel} cannot reach an internal service`, async () => {
      expect(await load(page)).toBe("clean");
      await Bun.sleep(500);
      expect(internalHits).toEqual([]);
    });
  }

  test("a dedicated Worker cannot open a WebSocket to an internal service", async () => {
    // routeWebSocket does not see worker WebSockets.
    expect(await load("worker-websocket.html")).toBe("clean");
    await Bun.sleep(500);
    expect(internalHits).toEqual([]);
  });

  test("a redirect hop to an internal service taints the capture and never reaches it", async () => {
    expect(await load("redirect.html")).toBe("tainted");
    // Playwright continues redirect hops without routing them; the proxy still
    // refuses the hop at the network layer.
    expect(internalHits).toEqual([]);
  });
});

describe.skipIf(!RUN_E2E)("product capture paths (real browser)", () => {
  test("Trends/OG screenshot keeps a clean artifact render", async () => {
    const out = join(outDir, "clean.jpg");
    const ok = await capturePageScreenshot(`${artifactPrefix()}iframe.html`, out, {
      allowedInternalPrefix: artifactPrefix(),
      maxRetries: 0,
    });
    expect(ok).toBe(true);
    expect(existsSync(out)).toBe(true);
    expect(internalHits).toEqual([]);
  }, 60_000);

  test("Trends/OG screenshot of a page that redirects into the private network is never written", async () => {
    const out = join(outDir, "tainted.jpg");
    const ok = await capturePageScreenshot(`${artifactPrefix()}redirect.html`, out, {
      allowedInternalPrefix: artifactPrefix(),
      maxRetries: 0,
    });
    expect(ok).toBe(false);
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  test("URL import rejects a page that redirects into the private network", async () => {
    // Fixture mode admits the fixture's own origin; the internal server is a
    // different origin and stays blocked.
    await expect(crawlUrl(`${artifactPrefix()}redirect.html`, { browser, allowHttp: true })).rejects.toBeInstanceOf(
      SsrfGuardRejectionError,
    );
  }, 60_000);
});

describe.skipIf(!RUN_E2E)("egress proxy WebSocket transport (real browser)", () => {
  // Chromium carries ws:// through an HTTP proxy as a CONNECT tunnel, not as an
  // absolute-form Upgrade request, so the proxy needs no `upgrade` handler.
  // The echo server is on loopback, so a policy that admits one fixture host
  // name and dials loopback stands in for an allowed public host.
  const PUBLIC_HOST = "echo.public.test";

  test("a page's ws:// WebSocket to an allowed public host connects through a CONNECT tunnel", async () => {
    const echo = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response("not a websocket", { status: 400 });
      },
      websocket: {
        message(ws, message) {
          ws.send(`echo:${message}`);
        },
      },
    });
    const checked: string[] = [];
    const proxy = await startEgressProxy({
      resolveTarget: async (rawUrl) => {
        checked.push(rawUrl);
        return new URL(rawUrl).hostname === PUBLIC_HOST
          ? { allow: true, connectHost: "127.0.0.1" }
          : { allow: false, reason: "reserved_ip" };
      },
      isSealed: () => false,
    });
    const context = await browser.newContext({ proxy: { server: proxy.server } });
    try {
      const page = await context.newPage();
      const open = (host: string) =>
        page.evaluate(
          (url) =>
            new Promise<string>((resolve) => {
              const ws = new WebSocket(url);
              ws.onopen = () => ws.send("ping");
              ws.onmessage = (event) => resolve(String(event.data));
              ws.onerror = () => resolve("error");
            }),
          `ws://${host}:${echo.port}/socket`,
        );
      expect(await open(PUBLIC_HOST)).toBe("echo:ping");
      expect(await open("blocked.public.test")).toBe("error");
      // Both sockets reached the policy as CONNECT tunnels (checked as https URLs).
      expect(checked).toEqual([`https://${PUBLIC_HOST}:${echo.port}/`, `https://blocked.public.test:${echo.port}/`]);
    } finally {
      await context.close();
      await proxy.close();
      echo.stop(true);
    }
  }, 60_000);
});
