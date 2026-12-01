/**
 * PPTX (read-only) renderer — every slide rendered as a Chromium screenshot,
 * embedded as a single full-bleed Picture in the output deck.
 *
 * Design intent: "read-only" means the recipient cannot edit text, move
 * shapes, or restyle the deck — the output is fundamentally a slide-show of
 * bitmap images. There is no editable structure to mutate.
 *
 * Why screenshots ALWAYS, even for native-PPTX (slide.json) runs:
 *   We previously had a fast path that sent the SlideSpec to the sidecar
 *   with `lockShapes: true`, betting that PowerPoint's `<a:spLocks/>` /
 *   `<a:picLocks/>` attributes would honour read-only intent. They do NOT
 *   in practice — every major PPTX consumer (PowerPoint, Keynote, Google
 *   Slides) treats those locks as advisory: a user can re-enter text edit
 *   mode with F2, ungroup elements via macros, or simply ignore them. A
 *   "read-only" PPTX that is actually editable is a contract violation,
 *   not a UX choice. Real read-only requires raster slides.
 *
 * Pipeline for both native and HTML inputs:
 *   1. `materializeSlideSpecsAsHtml` writes `index.html` next to any
 *      `slide.json` it finds (idempotent — no-op when HTML already exists).
 *   2. `scanArtifactsForExport` enumerates slide HTML files in deck order.
 *   3. Chromium screenshots each slide at PRESENTATION_VIEWPORT (1920×1080)
 *      with deviceScaleFactor: 2 for crisp projection.
 *   4. Each PNG is embedded as a full-bleed `image` SlideElement and shipped
 *      to the sidecar as a one-element-per-slide spec. The sidecar paints
 *      it as a Picture covering the slide — no text frames, no shapes.
 *
 * Output: artifacts/{runId}/exports/pptx-screens.pptx
 *
 * Sidecar contract: NO `lockShapes` flag — the deck is genuinely read-only
 * by virtue of being one bitmap per slide; there are no shapes to lock.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { createLogger } from "@/shared/logger.ts";
import { createArtifactDiskServer } from "@/tools/browser/artifact-disk-server.ts";
import { openConfinedContext } from "@/tools/browser/egress-guard.ts";
import { launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import { materializeSlideSpecsAsHtml } from "../materialize-slide-html.ts";
import { renderPptx, type SlideElement, type SlideSpec } from "../pptx-sidecar-client.ts";
import { registerRenderer } from "../registry.ts";
import {
  injectBase,
  PER_PAGE_SETTLE_MS as PER_SLIDE_SETTLE_MS,
  PER_PAGE_TIMEOUT_MS as PER_SLIDE_TIMEOUT_MS,
  phaseSegment,
  runArtifactsPrefix,
  TOTAL_JOB_TIMEOUT_MS,
} from "../renderer-helpers.ts";
import { NoHtmlArtifactError, scanArtifactsForExport } from "../scan.ts";
import { PRESENTATION_VIEWPORT } from "../slide-spec-builder.ts";
import type { ExportRenderer, ExportRenderInput, ExportRenderResult } from "../types.ts";
import { PptxRequiresPresentationError } from "./pptx-errors.ts";

const log = createLogger("export-pptx-screens");

export { PptxRequiresPresentationError };

/**
 * Total-job timeout fired with one or more slides still un-rendered. We refuse
 * to ship a truncated deck — caller marks the export FAILED so the cache never
 * stores a silently-incomplete result that subsequent identical requests would
 * return verbatim.
 */
export class PptxJobTimeoutError extends Error {
  readonly code = "pptx_job_timeout" as const;
  constructor(rendered: number, expected: number) {
    super(
      `PPTX export exceeded total time budget — rendered ${rendered}/${expected} slides before timeout. Refusing to ship a truncated deck.`,
    );
    this.name = "PptxJobTimeoutError";
  }
}

export class PptxAssetUnavailableError extends Error {
  readonly code = "presentation_source_invalid" as const;
  constructor() {
    super("A presentation asset is missing, unsafe, or outside the selected bundle");
    this.name = "PptxAssetUnavailableError";
  }
}

async function renderPptxScreens(input: ExportRenderInput): Promise<ExportRenderResult> {
  // Native-PPTX runs ship `slide.json` files. Materialize each as a sibling
  // `index.html` so the screenshot pipeline below works uniformly across
  // native and HTML decks. Idempotent — a no-op when HTML already exists.
  await materializeSlideSpecsAsHtml(input.artifactRoot, input.selectedPhases);

  const scan = await scanArtifactsForExport(input.artifactRoot, { selectedPhases: input.selectedPhases });
  if (!scan) throw new NoHtmlArtifactError();
  if (scan.kind !== "presentation") {
    throw new PptxRequiresPresentationError();
  }

  const sourceSlides = await Promise.all(
    scan.entries.map(async (entry) => {
      const phaseRel = phaseSegment(input.artifactRoot, entry.phaseDir);
      return {
        html: await readFile(entry.htmlPath, "utf8"),
        baseHref: `${runArtifactsPrefix(input.runId)}${phaseRel}/`,
      };
    }),
  );
  const pptxBytes = await renderScreenshotPptxBytes({
    slides: sourceSlides,
    signal: input.signal,
    allowedInternalPrefix: runArtifactsPrefix(input.runId),
  });

  log.info("pptx-screens slide screenshots ready", {
    run_id: input.runId,
    slide_count: sourceSlides.length,
  });

  const exportsDir = join(input.artifactRoot, "exports");
  await mkdir(exportsDir, { recursive: true });
  const filePath = join(exportsDir, "pptx-screens.pptx");
  await writeFile(filePath, pptxBytes);

  return {
    filePath,
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    filename: `${input.projectName}.pptx`,
    sizeBytes: pptxBytes.byteLength,
    metadata: {
      kind: scan.kind,
      slide_count: sourceSlides.length,
      format: "screens",
    },
  };
}

export interface ScreenshotPptxSlide {
  html: string;
  baseHref: string;
}

export interface ScreenshotPptxAsset {
  body: Uint8Array;
  contentType: string;
}

export interface RenderScreenshotPptxBytesInput {
  slides: readonly ScreenshotPptxSlide[];
  signal: AbortSignal;
  resolveAsset?: (url: string) => Promise<ScreenshotPptxAsset | null>;
  /**
   * Without `resolveAsset`, slides load assets over the network in a confined
   * context; this is the run's own artifact route, the only internal prefix allowed.
   */
  allowedInternalPrefix?: string;
}

/** Shared raster-only PPTX byte renderer. V2 callers inject a closed asset resolver. */
export async function renderScreenshotPptxBytes(input: RenderScreenshotPptxBytesInput): Promise<Uint8Array> {
  if (input.slides.length === 0) throw new Error("No slides extracted from presentation HTML");
  const jobAbort = new AbortController();
  const jobDeadline = setTimeout(() => jobAbort.abort(), TOTAL_JOB_TIMEOUT_MS);
  if (input.signal.aborted) jobAbort.abort();
  const onCallerAbort = () => jobAbort.abort();
  input.signal.addEventListener("abort", onCallerAbort, { once: true });
  const browser = await launchHeadlessChromium();
  const specs: SlideSpec[] = [];
  try {
    for (const slide of input.slides) {
      if (jobAbort.signal.aborted) throw new PptxJobTimeoutError(specs.length, input.slides.length);
      let png: Uint8Array;
      try {
        png = await screenshotSlide(browser, slide.html, slide.baseHref, jobAbort.signal, input);
      } catch (error) {
        if (jobAbort.signal.aborted) throw new PptxJobTimeoutError(specs.length, input.slides.length);
        throw error;
      }
      specs.push(bytesToFullBleedSpec(png));
    }
    if (jobAbort.signal.aborted) throw new PptxJobTimeoutError(specs.length, input.slides.length);
    const pptx = await renderPptx({ slides: specs }, jobAbort.signal);
    if (pptx.byteLength < 4 || pptx[0] !== 0x50 || pptx[1] !== 0x4b || pptx[2] !== 0x03 || pptx[3] !== 0x04) {
      throw new Error("PPTX sidecar returned invalid bytes");
    }
    return pptx;
  } finally {
    clearTimeout(jobDeadline);
    input.signal.removeEventListener("abort", onCallerAbort);
    await browser.close().catch(() => {});
  }
}

async function screenshotSlide(
  browser: Browser,
  html: string,
  baseHref: string,
  signal: AbortSignal,
  sources: Pick<RenderScreenshotPptxBytesInput, "resolveAsset" | "allowedInternalPrefix">,
): Promise<Uint8Array> {
  const withBase = injectBase(html, baseHref);
  const { resolveAsset } = sources;
  const contextOptions = {
    viewport: { width: PRESENTATION_VIEWPORT.width, height: PRESENTATION_VIEWPORT.height },
    deviceScaleFactor: 2,
  };
  // Every slide runs confined: its traffic goes through the egress proxy, so a
  // channel no route handler sees (speculation prefetch, workers) still cannot
  // reach an internal host. With a closed asset resolver, its route handler is
  // registered after the guard's, so it answers every request itself.
  const { context, guard: egressGuard } = await openConfinedContext(browser, contextOptions, {
    allowedInternalPrefixes: !resolveAsset && sources.allowedInternalPrefix ? [sources.allowedInternalPrefix] : [],
    serveAllowedInternal: createArtifactDiskServer(),
  });
  const closeOnAbort = () => {
    void context.close().catch(() => {});
  };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  try {
    let assetFailure: PptxAssetUnavailableError | null = null;
    if (resolveAsset) {
      await context.route("**/*", async (route) => {
        const url = route.request().url();
        const asset = await resolveAsset(url);
        if (!asset) {
          assetFailure = new PptxAssetUnavailableError();
          await route.abort("blockedbyclient");
          return;
        }
        await route.fulfill({ body: Buffer.from(asset.body), contentType: asset.contentType });
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
    }
    const page = await context.newPage();
    try {
      await page.setContent(withBase, {
        waitUntil: "networkidle",
        timeout: PER_SLIDE_TIMEOUT_MS,
      });
      await page.evaluate(() => document.fonts.ready.catch(() => undefined));
      await new Promise((r) => setTimeout(r, PER_SLIDE_SETTLE_MS));
      if (assetFailure) throw assetFailure;
      if (signal.aborted) throw new Error("aborted");

      const buf = await page.screenshot({
        type: "png",
        fullPage: false,
        clip: {
          x: 0,
          y: 0,
          width: PRESENTATION_VIEWPORT.width,
          height: PRESENTATION_VIEWPORT.height,
        },
      });
      await egressGuard.assertClean();
      return new Uint8Array(buf);
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    signal.removeEventListener("abort", closeOnAbort);
    await context.close().catch(() => {});
  }
}

function bytesToFullBleedSpec(pngBytes: Uint8Array): SlideSpec {
  const base64 = Buffer.from(pngBytes).toString("base64");
  const element: SlideElement = {
    type: "image",
    x: 0,
    y: 0,
    width: PRESENTATION_VIEWPORT.width,
    height: PRESENTATION_VIEWPORT.height,
    src: `data:image/png;base64,${base64}`,
  };
  return {
    width: PRESENTATION_VIEWPORT.width,
    height: PRESENTATION_VIEWPORT.height,
    elements: [element],
  };
}

const pptxScreensRenderer: ExportRenderer = {
  format: "pptx_screens",
  render: renderPptxScreens,
};

registerRenderer(pptxScreensRenderer);

export { pptxScreensRenderer };
