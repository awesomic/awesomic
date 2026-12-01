/**
 * OG images and Trends thumbnails are captured by navigating Studio's own
 * headless Chromium to a session file or artifact URL. Studio answers a
 * top-level visit to a user page with the share page or a download (the
 * phishing fix in api/routes/sandbox-csp.ts), so the capture must still get the
 * real page — and keep its sandbox — through the confined capture context.
 * Real Chromium, real headers, local server.
 *
 * Opt-in (RUN_E2E=1): other `tools` files replace `playwright-core` with a
 * process-wide `mock.module`, so this file runs in its own bun process (CI suite
 * `browser-egress-e2e`).
 * Run: RUN_E2E=1 bun test src/tools/__tests__/page-screenshot-served-page.e2e.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { artifactStaticHeaders } from "@/api/routes/artifact-static.ts";
import { isTopLevelDocumentRequest, sandboxedResponseHeaders } from "@/api/routes/sandbox-csp.ts";
import { publicAgentPreviewPath } from "@/shared/public-agent-preview-path.ts";
import { type ContextEgressGuard, gotoGuarded, openConfinedContext } from "../browser/egress-guard.ts";
import {
  capturePageScreenshot,
  closePageScreenshotBrowser,
  createServedFileReader,
  SERVED_FILE_MAX_BYTES,
} from "../page-screenshot.ts";
import { launchHeadlessChromium } from "../playwright-launch.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const PAGE_PATH = `/agent/sessions/${SESSION_ID}/files/site/index.html`;
const STYLE_PATH = `/agent/sessions/${SESSION_ID}/files/site/style.css`;
const ARTIFACT_PATH = "/artifacts/22222222-2222-4222-8222-222222222222/ui_design/index.html";
const ARTIFACT_STYLE_PATH = "/artifacts/22222222-2222-4222-8222-222222222222/ui_design/style.css";
const PAGE_HTML =
  '<!doctype html><link rel="stylesheet" href="style.css"><h1 id="title">Real page</h1>' +
  "<script>document.getElementById('title').dataset.origin = String(self.origin)</script>";
const LOAD_TIMEOUT_MS = 15_000;

/** A shared page that points at an internal service, at Studio's own non-file routes, and at a sibling session. */
const REACHING_PAGE_PATH = `/agent/sessions/${SESSION_ID}/files/site/reach.html`;
const OUTSIDE_ROOT_PATHS = [
  "/internal/runtime/runner/heartbeat",
  "/agent/sessions/33333333-3333-4333-8333-333333333333/files/secret.png",
  "/artifacts/22222222-2222-4222-8222-222222222222/ui_design/index.html",
];
function reachingPageHtml(): string {
  const internal = `http://127.0.0.1:${internalService.port}`;
  return [
    `<!doctype html><link rel="stylesheet" href="${internal}/leak.css">`,
    `<style>body { background: url("${internal}/leak-bg.png") }</style>`,
    `<img src="${internal}/leak.png">`,
    ...OUTSIDE_ROOT_PATHS.map((path) => `<img src="${path}">`),
    '<h1 id="title">Real page</h1>',
  ].join("");
}

/** A shared page with a large video in its own folder. */
const VIDEO_PAGE_PATH = `/agent/sessions/${SESSION_ID}/files/site/video.html`;
const BIG_VIDEO_PATH = `/agent/sessions/${SESSION_ID}/files/site/big.mp4`;
const BIG_FILE_BYTES = 6 * SERVED_FILE_MAX_BYTES;
const WRITE_CHUNK_BYTES = 1024 * 1024;
/** The large file on disk, served with its real Content-Length the way Studio's file routes serve one. */
let bigFilePath: string;
/** Bytes the large-file route sent as ranges; a whole-file read never touches it. */
let bigFileRangeBytesServed = 0;
async function writeBigFile(path: string): Promise<void> {
  const sink = Bun.file(path).writer();
  const chunk = new Uint8Array(WRITE_CHUNK_BYTES);
  for (let written = 0; written < BIG_FILE_BYTES; written += WRITE_CHUNK_BYTES) sink.write(chunk);
  await sink.end();
}

let server: ReturnType<typeof Bun.serve>;
/** Stands in for an internal address (metadata service, another container). */
let internalService: ReturnType<typeof Bun.serve>;
/** Requests the internal service received with no Fetch Metadata — i.e. from the worker's own `fetch`, not Chromium. */
const internalWorkerFetches: string[] = [];
const studioRequests: string[] = [];
let browser: Browser;
let context: BrowserContext | undefined;
let outputDir: string;
const RUN_E2E = process.env.RUN_E2E === "1";

/** Serves a session page the way the session-file route does: top-level visits go to the share page. */
function serve(req: Request): Response {
  const { pathname } = new URL(req.url);
  if (pathname === PAGE_PATH) {
    if (isTopLevelDocumentRequest(req)) {
      return new Response(null, {
        status: 302,
        headers: { Location: publicAgentPreviewPath(SESSION_ID, "site/index.html") },
      });
    }
    return new Response(PAGE_HTML, {
      headers: { "Content-Type": "text/html", ...sandboxedResponseHeaders("text/html", req) },
    });
  }
  if (pathname === ARTIFACT_PATH) {
    // A legacy run's page: a top-level visit is answered as a download.
    return new Response(PAGE_HTML, {
      headers: artifactStaticHeaders({ request: req, contentType: "text/html", cacheControl: "no-cache" }),
    });
  }
  studioRequests.push(pathname);
  if (pathname === VIDEO_PAGE_PATH) {
    return new Response(`${PAGE_HTML}<video src="big.mp4" preload="auto"></video>`, {
      headers: { "Content-Type": "text/html", ...sandboxedResponseHeaders("text/html", req) },
    });
  }
  if (pathname === BIG_VIDEO_PATH) {
    // Byte ranges as Studio's session-file route serves them (`parseByteRange` in agent-cwd.ts).
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
    const headers = { "Content-Type": "video/mp4", ...sandboxedResponseHeaders("video/mp4", req) };
    if (!range) return new Response(Bun.file(bigFilePath), { headers });
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), BIG_FILE_BYTES - 1);
    bigFileRangeBytesServed += end - start + 1;
    return new Response(Bun.file(bigFilePath).slice(start, end + 1), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${BIG_FILE_BYTES}` },
    });
  }
  if (pathname === REACHING_PAGE_PATH) {
    return new Response(reachingPageHtml(), {
      headers: { "Content-Type": "text/html", ...sandboxedResponseHeaders("text/html", req) },
    });
  }
  if (pathname === STYLE_PATH || pathname === ARTIFACT_STYLE_PATH) {
    return new Response("h1 { color: rgb(1, 2, 3); }", {
      headers: { "Content-Type": "text/css", ...sandboxedResponseHeaders("text/css", req) },
    });
  }
  return new Response("Not Found", { status: 404 });
}

beforeAll(async () => {
  if (!RUN_E2E) return;
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  internalService = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      if (!req.headers.has("sec-fetch-mode")) internalWorkerFetches.push(new URL(req.url).pathname);
      return new Response("internal secret");
    },
  });
  browser = await launchHeadlessChromium();
  outputDir = mkdtempSync(join(tmpdir(), "served-page-capture-"));
  bigFilePath = join(outputDir, "big.mp4");
  await writeBigFile(bigFilePath);
});

afterAll(async () => {
  if (!RUN_E2E) return;
  await context?.close();
  await browser?.close();
  // This file runs in its own bun process (CI suite `browser-egress-e2e`), so it
  // owns `capturePageScreenshot`'s process-wide browser too.
  await closePageScreenshotBrowser();
  server?.stop(true);
  internalService?.stop(true);
  rmSync(outputDir, { recursive: true, force: true });
});

const origin = () => `http://127.0.0.1:${server.port}`;
const SESSION_PREFIX = `/agent/sessions/${SESSION_ID}/files/`;
const ARTIFACT_PREFIX = "/artifacts/22222222-2222-4222-8222-222222222222/";

/** Opens `path` the way `capturePageScreenshot` does: confined context, worker-served file root. */
async function captureTab(path: string, prefix: string): Promise<{ tab: Page; guard: ContextEgressGuard }> {
  await context?.close();
  const confined = await openConfinedContext(
    browser,
    {},
    { allowedInternalPrefixes: [`${origin()}${prefix}`], serveAllowedInternal: createServedFileReader() },
  );
  context = confined.context;
  const tab = await context.newPage();
  await gotoGuarded(tab, `${origin()}${path}`, { waitUntil: "networkidle", timeout: LOAD_TIMEOUT_MS }, confined.guard);
  return { tab, guard: confined.guard };
}

describe.skipIf(!RUN_E2E)("capturing a Studio-served user page", () => {
  test("a plain navigation is sent to the share page, as a person would be", async () => {
    await context?.close();
    context = await browser.newContext();
    const tab = await context.newPage();
    await tab.goto(`${origin()}${PAGE_PATH}`, { timeout: LOAD_TIMEOUT_MS });
    expect(new URL(tab.url()).pathname).toBe(`/share/agent/${SESSION_ID}/preview`);
    expect(await tab.locator("#title").count()).toBe(0);
  });

  for (const [label, path, prefix] of [
    ["a shared session page (OG image, Trends thumbnail)", PAGE_PATH, SESSION_PREFIX],
    ["a legacy run artifact (Trends thumbnail)", ARTIFACT_PATH, ARTIFACT_PREFIX],
  ] as const) {
    test(`the capture of ${label} gets the real page, its stylesheet, and keeps the sandbox`, async () => {
      const { tab, guard } = await captureTab(path, prefix);

      expect(tab.url()).toBe(`${origin()}${path}`);
      const title = tab.locator("#title");
      expect(await title.textContent()).toBe("Real page");
      expect(await title.evaluate((node) => getComputedStyle(node).color)).toBe("rgb(1, 2, 3)");
      // Opaque origin: the sandbox CSP from the served response still applies.
      expect(await title.getAttribute("data-origin")).toBe("null");
      await guard.assertClean();
    });
  }

  test("the worker reads only the page's own file root: internal hosts and other Studio routes are never fetched", async () => {
    studioRequests.length = 0;
    internalWorkerFetches.length = 0;
    const { tab, guard } = await captureTab(REACHING_PAGE_PATH, SESSION_PREFIX);

    expect(await tab.locator("#title").textContent()).toBe("Real page");
    expect(internalWorkerFetches).toEqual([]);
    expect(studioRequests).toEqual([REACHING_PAGE_PATH]);
    await guard.assertClean();
  });

  test("capturePageScreenshot writes the OG/Trends image of the real page", async () => {
    const outputPath = join(outputDir, "og.jpg");
    const ok = await capturePageScreenshot(`${origin()}${PAGE_PATH}`, outputPath, {
      allowedInternalPrefix: `${origin()}${SESSION_PREFIX}`,
      maxRetries: 0,
    });
    expect(ok).toBe(true);
    expect(existsSync(outputPath)).toBe(true);
  });

  test("a large video beside the page is cut off at the file cap and the capture still completes", async () => {
    bigFileRangeBytesServed = 0;
    const rssBefore = process.memoryUsage().rss;
    const started = Date.now();
    const outputPath = join(outputDir, "video.jpg");
    const ok = await capturePageScreenshot(`${origin()}${VIDEO_PAGE_PATH}`, outputPath, {
      allowedInternalPrefix: `${origin()}${SESSION_PREFIX}`,
      maxRetries: 0,
    });

    expect(ok).toBe(true);
    expect(existsSync(outputPath)).toBe(true);
    // The server sent one probe byte (a media retry is answered without a read),
    // and the worker refused the file on the probe's stated size, never reading it.
    expect(bigFileRangeBytesServed).toBe(1);
    expect(process.memoryUsage().rss - rssBefore).toBeLessThan(BIG_FILE_BYTES / 2);
    expect(Date.now() - started).toBeLessThan(LOAD_TIMEOUT_MS * 2);
  });
});
