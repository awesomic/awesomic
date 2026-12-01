/**
 * The worker's own renderers read a run's files from disk, through the confined
 * context, with no HTTP call to the artifact route (which has no loopback
 * exemption). Real Chromium; nothing listens on the origin the pages name.
 *
 * Opt-in (RUN_E2E=1), in its own bun process like the other browser egress files.
 * Run: RUN_E2E=1 bun test src/tools/browser/__tests__/artifact-disk-server.e2e.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Browser } from "playwright-core";
import { buildSlideSpec } from "@/export/slide-spec-builder.ts";
import { renderPresentationPdf } from "@/presentations/pdf-export-service.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { capturePageScreenshot, closePageScreenshotBrowser } from "../../page-screenshot.ts";
import { launchHeadlessChromium } from "../../playwright-launch.ts";
import { createArtifactDiskServer } from "../artifact-disk-server.ts";
import { openConfinedContext } from "../egress-guard.ts";

const RUN_E2E = process.env.RUN_E2E === "1";
const RUN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01";
const PARENT_RUN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccc03";
const FOREIGN_RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02";
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
/** Nothing listens here: a page that reached it over HTTP would fail to load. */
const DEAD_ORIGIN = "http://127.0.0.1:9";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

let browser: Browser;

beforeAll(async () => {
  if (!RUN_E2E) return;
  for (const run of [RUN_ID, FOREIGN_RUN_ID, PARENT_RUN_ID]) {
    await mkdir(join(ARTIFACTS_DIR, run, "slides"), { recursive: true });
    await writeFile(join(ARTIFACTS_DIR, run, "slides", "pic.png"), PNG_1X1);
  }
  await writeFile(
    join(ARTIFACTS_DIR, RUN_ID, "slides", "index.html"),
    '<!doctype html><link rel="stylesheet" href="deck.css"><img id="own" src="pic.png" width="200" height="200">',
  );
  await writeFile(join(ARTIFACTS_DIR, RUN_ID, "slides", "deck.css"), "body { background: #123456 }");
  await writeFile(
    join(ARTIFACTS_DIR, PARENT_RUN_ID, "slides", "index.html"),
    '<!doctype html><img src="pic.png" width="200" height="200">',
  );
  browser = await launchHeadlessChromium();
});

afterAll(async () => {
  if (!RUN_E2E) return;
  await browser?.close();
  for (const run of [RUN_ID, FOREIGN_RUN_ID, PARENT_RUN_ID])
    await rm(join(ARTIFACTS_DIR, run), { recursive: true, force: true });
});

/** Stands in for the worker's artifact route, which answers a credential-less request 401. */
async function withRecordingRoute<T>(run: (origin: string, requests: string[]) => Promise<T>): Promise<T> {
  const requests: string[] = [];
  const route = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return new Response(null, { status: 401 });
    },
  });
  try {
    return await run(`http://127.0.0.1:${route.port}`, requests);
  } finally {
    await route.stop(true);
  }
}

describe.skipIf(!RUN_E2E)("confined renderer reads artifacts from disk", () => {
  test("loads the run's own image and stylesheet, and refuses a foreign run's image", async () => {
    const prefix = `${DEAD_ORIGIN}/artifacts/${RUN_ID}/`;
    const { context, guard } = await openConfinedContext(
      browser,
      { viewport: { width: 400, height: 300 } },
      { allowedInternalPrefixes: [prefix], serveAllowedInternal: createArtifactDiskServer() },
    );
    try {
      const page = await context.newPage();
      await page.setContent(
        `<!doctype html><base href="${prefix}slides/"><link rel="stylesheet" href="deck.css">` +
          `<img id="own" src="pic.png"><img id="foreign" src="${DEAD_ORIGIN}/artifacts/${FOREIGN_RUN_ID}/slides/pic.png">`,
        { waitUntil: "networkidle" },
      );
      const loaded = await page.evaluate(() => ({
        own: (document.getElementById("own") as HTMLImageElement).naturalWidth,
        foreign: (document.getElementById("foreign") as HTMLImageElement).naturalWidth,
        background: getComputedStyle(document.body).backgroundColor,
      }));
      expect(loaded).toEqual({ own: 1, foreign: 0, background: "rgb(18, 52, 86)" });
    } finally {
      await context.close();
      void guard;
    }
  });

  test("the presentation PDF export renders without one request reaching the artifact route", async () => {
    await withRecordingRoute(async (origin, requests) => {
      const slide = { index: 1, title: "One", path: "slides/index.html", status: "ready" as const };
      const pdf = await renderPresentationPdf(RUN_ID, [slide], "16:9", origin);
      expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
      expect(requests).toEqual([]);
    });
  });

  test("a revision's slide inherited from the parent run (manifest /api/artifacts path) renders in the PDF", async () => {
    await withRecordingRoute(async (origin, requests) => {
      const slide = {
        index: 1,
        title: "Inherited",
        path: `/api/artifacts/${PARENT_RUN_ID}/slides/index.html`,
        status: "ready" as const,
      };
      const pdf = await renderPresentationPdf(RUN_ID, [slide], "16:9", origin);
      expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
      expect(requests).toEqual([]);
    });
  });

  test("the editable PPTX slide walk reads the page's files from disk", async () => {
    await withRecordingRoute(async (origin, requests) => {
      const prefix = `${origin}/artifacts/${RUN_ID}/`;
      const spec = await buildSlideSpec(
        browser,
        join(ARTIFACTS_DIR, RUN_ID, "slides", "index.html"),
        `${prefix}slides/`,
        prefix,
        join(ARTIFACTS_DIR, RUN_ID),
        new AbortController().signal,
      );
      expect(JSON.stringify(spec)).toContain("image");
      expect(requests).toEqual([]);
    });
  });

  test("a Trends/OG-style screenshot of a run page is taken from disk", async () => {
    await withRecordingRoute(async (origin, requests) => {
      const prefix = `${origin}/artifacts/${RUN_ID}/`;
      const out = join(ARTIFACTS_DIR, RUN_ID, "shot.jpg");
      const ok = await capturePageScreenshot(`${prefix}slides/index.html`, out, {
        allowedInternalPrefix: prefix,
        // No reader passed: an /artifacts/ prefix defaults to the disk reader.
        maxRetries: 0,
      });
      expect(ok).toBe(true);
      expect(existsSync(out)).toBe(true);
      expect(requests).toEqual([]);
    });
    await closePageScreenshotBrowser();
  });
});
