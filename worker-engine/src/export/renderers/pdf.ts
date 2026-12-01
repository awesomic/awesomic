/**
 * PDF renderer — Playwright headless Chromium → pdf-lib merged document.
 *
 * Output mapping by scan kind:
 *   landing_page (single page) → one .pdf
 *   site (multi-page)          → .zip of one .pdf per page (filename: {slug}.pdf)
 *   presentation               → one merged .pdf (slideshow, PowerPoint 16:9)
 *
 * Asset resolution:
 *   `<base href="http://127.0.0.1:{PORT}/artifacts/{runId}/{phase}/">`
 *   The worker's own public /artifacts/ route serves the source files without
 *   auth (matches the existing presentations/pdf-export-service.ts pattern).
 *   `setContent + <base>` plays nicely with this; file:// did not (Chromium
 *   refuses asset loads from about:blank-loaded documents).
 *
 * Page sizing:
 *   - landing_page / site: render at 1280px viewport (typical design width),
 *     output at user-selected format (A4 / Letter, portrait / landscape) with
 *     scale auto-derived from paperWidthPx / viewportWidth so the design fits
 *     each paper page proportionally.
 *   - presentation: 13.333 × 7.5in fixed (PowerPoint 16:9), no scaling — the
 *     1920×1080 viewport renders 1:1 at 144 dpi.
 *
 * Browser lifecycle:
 *   Fresh chromium per export call — slow (~2-3s startup) but isolated from
 *   the existing presentations service singleton. When prod throughput is a
 *   concern, extract a shared pool to export/browser-pool.ts.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import type { Browser } from "playwright-core";
import { createLogger } from "@/shared/logger.ts";
import { createArtifactDiskServer } from "@/tools/browser/artifact-disk-server.ts";
import { openConfinedContext } from "@/tools/browser/egress-guard.ts";
import { launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import { materializeSlideSpecsAsHtml } from "../materialize-slide-html.ts";
import { registerRenderer } from "../registry.ts";
import {
  injectBase,
  PER_PAGE_SETTLE_MS,
  PER_PAGE_TIMEOUT_MS,
  phaseSegment,
  runArtifactsPrefix,
  TOTAL_JOB_TIMEOUT_MS,
} from "../renderer-helpers.ts";
import {
  type ExportArtifactEntry,
  type ExportArtifactScan,
  NoHtmlArtifactError,
  scanArtifactsForExport,
} from "../scan.ts";
import { PRESENTATION_VIEWPORT } from "../slide-spec-builder.ts";
import type { ExportOptions, ExportRenderer, ExportRenderInput, ExportRenderResult } from "../types.ts";

const log = createLogger("export-pdf");

/** Standard "design viewport" — wide enough that most generated landing pages render without breakage. */
const DESIGN_VIEWPORT = { width: 1280, height: 720 } as const;

interface PaperSpec {
  format: "A4" | "Letter";
  /** When true, page.pdf is invoked with `landscape: true`. */
  landscape: boolean;
  /** Paper width in CSS pixels at 96 dpi — used to derive scale to fit the design viewport. */
  paperWidthPx: number;
}

/** Map user options → page.pdf format + landscape + width-in-px (for scale calc). */
function paperSpec(options: ExportOptions): PaperSpec {
  const isLetter = options.size === "letter";
  const isLandscape = options.orientation === "landscape";
  const widths: Record<string, number> = {
    a4_portrait: 794, // 8.27in × 96
    a4_landscape: 1123, // 11.69in × 96
    letter_portrait: 816, // 8.5in × 96
    letter_landscape: 1056, // 11in × 96
  };
  const key = `${isLetter ? "letter" : "a4"}_${isLandscape ? "landscape" : "portrait"}`;
  return {
    format: isLetter ? "Letter" : "A4",
    landscape: isLandscape,
    paperWidthPx: widths[key] ?? 794,
  };
}

interface PresentationSlideSize {
  width: string;
  height: string;
}
const PRESENTATION_SLIDE_SIZE: PresentationSlideSize = { width: "13.333in", height: "7.5in" };

/** Page-break helpers + minor print tweaks injected as a `<style>` tag. */
const PRINT_STYLES = `
  @media print {
    section, header, footer, [class*="section"], [class*="hero"], [class*="cta"] {
      page-break-inside: avoid;
      break-inside: avoid;
    }
    img, video, canvas {
      max-width: 100% !important;
      height: auto !important;
    }
    body {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
`;

interface RenderPageArgs {
  browser: Browser;
  htmlPath: string;
  baseHref: string;
  /** The run's own artifact route: the only internal prefix the page may load. */
  allowedInternalPrefix: string;
  signal: AbortSignal;
  /** Either "paper" (landing/site, scale-to-paper) or "presentation" (fixed slide). */
  mode: "paper" | "presentation";
  paper?: PaperSpec;
}

async function renderPdfPage(args: RenderPageArgs): Promise<Uint8Array> {
  if (args.signal.aborted) throw new Error("Export aborted");

  const html = await readFile(args.htmlPath, "utf8");
  const withBase = injectBase(html, args.baseHref);

  const viewport = args.mode === "presentation" ? PRESENTATION_VIEWPORT : DESIGN_VIEWPORT;

  const { context, guard } = await openConfinedContext(
    args.browser,
    { viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 2 },
    { allowedInternalPrefixes: [args.allowedInternalPrefix], serveAllowedInternal: createArtifactDiskServer() },
  );
  try {
    const page = await context.newPage();
    try {
      await page.setContent(withBase, {
        waitUntil: "networkidle",
        timeout: PER_PAGE_TIMEOUT_MS,
      });
      await page.addStyleTag({ content: PRINT_STYLES });
      await page.evaluate(() => document.fonts.ready.catch(() => undefined));
      await new Promise((r) => setTimeout(r, PER_PAGE_SETTLE_MS));

      let pdfBuffer: Buffer;
      if (args.mode === "presentation") {
        pdfBuffer = await page.pdf({
          width: PRESENTATION_SLIDE_SIZE.width,
          height: PRESENTATION_SLIDE_SIZE.height,
          printBackground: true,
          margin: { top: "0", right: "0", bottom: "0", left: "0" },
        });
      } else {
        const paper = args.paper;
        if (!paper) throw new Error("paper spec required for non-presentation render");
        // Scale the design viewport (1280px) to fit paper width exactly.
        const scale = Math.min(2, Math.max(0.1, paper.paperWidthPx / DESIGN_VIEWPORT.width));
        pdfBuffer = await page.pdf({
          format: paper.format,
          landscape: paper.landscape,
          printBackground: true,
          scale,
          margin: { top: "0", right: "0", bottom: "0", left: "0" },
          preferCSSPageSize: false,
        });
      }
      // The exported file is what the user downloads; a page that reached an
      // internal address must not ship it.
      await guard.assertClean();
      return new Uint8Array(pdfBuffer);
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    await context.close().catch(() => {});
  }
}

interface RenderedPage {
  bytes: Uint8Array;
  /** Filename to use inside a zip (only relevant for site/multi-page). */
  outputName: string;
}

/** Replace the `.html` ending with `.pdf` for the per-page filename inside the zip. */
function pdfFilename(entry: ExportArtifactEntry): string {
  return entry.outputName.replace(/\.html$/i, ".pdf");
}

async function renderAllPages(
  browser: Browser,
  scan: ExportArtifactScan,
  input: ExportRenderInput,
  jobAbort: AbortController,
): Promise<RenderedPage[]> {
  const out: RenderedPage[] = [];
  const paper = paperSpec(input.options);
  const mode: "paper" | "presentation" = scan.kind === "presentation" ? "presentation" : "paper";

  for (const entry of scan.entries) {
    if (jobAbort.signal.aborted) {
      log.warn("PDF total-job timeout — returning partial result", {
        run_id: input.runId,
        rendered: out.length,
        total: scan.entries.length,
      });
      break;
    }
    const phaseRel = phaseSegment(input.artifactRoot, entry.phaseDir);
    const allowedInternalPrefix = runArtifactsPrefix(input.runId);
    const bytes = await renderPdfPage({
      browser,
      htmlPath: entry.htmlPath,
      baseHref: `${allowedInternalPrefix}${phaseRel}/`,
      allowedInternalPrefix,
      signal: jobAbort.signal,
      mode,
      paper: mode === "paper" ? paper : undefined,
    });
    out.push({ bytes, outputName: pdfFilename(entry) });
  }
  return out;
}

async function mergeIntoSinglePdf(pages: RenderedPage[]): Promise<Uint8Array> {
  const merged = await PDFDocument.create();
  for (const { bytes } of pages) {
    const src = await PDFDocument.load(bytes);
    const copied = await merged.copyPages(src, src.getPageIndices());
    for (const p of copied) merged.addPage(p);
  }
  return new Uint8Array(await merged.save());
}

async function packIntoZip(pages: RenderedPage[]): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const p of pages) zip.file(p.outputName, p.bytes);
  const bytes = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  return bytes;
}

async function renderPdf(input: ExportRenderInput): Promise<ExportRenderResult> {
  // Native-PPTX runs ship slide.json instead of index.html. Materialize them
  // as sibling index.html files first so the existing HTML-shaped scan +
  // Chromium-print pipeline works without further changes. Idempotent — a
  // no-op for HTML runs and for PPTX runs that already materialized.
  await materializeSlideSpecsAsHtml(input.artifactRoot, input.selectedPhases);

  const scan = await scanArtifactsForExport(input.artifactRoot, { selectedPhases: input.selectedPhases });
  if (!scan) throw new NoHtmlArtifactError();

  const jobAbort = new AbortController();
  const jobDeadline = setTimeout(() => jobAbort.abort(), TOTAL_JOB_TIMEOUT_MS);

  // Caller's signal aborts ours too — don't drop the link.
  if (input.signal.aborted) jobAbort.abort();
  const onCallerAbort = () => jobAbort.abort();
  input.signal.addEventListener("abort", onCallerAbort, { once: true });

  const browser = await launchHeadlessChromium();

  try {
    const rendered = await renderAllPages(browser, scan, input, jobAbort);
    if (rendered.length === 0) throw new Error("No pages rendered to PDF");

    const exportsDir = join(input.artifactRoot, "exports");
    await mkdir(exportsDir, { recursive: true });

    // Output mapping:
    //   single page → .pdf
    //   multi-page site → .zip of per-page PDFs
    //   presentation → merged .pdf slideshow
    if (scan.kind === "site" && rendered.length > 1) {
      const zipBytes = await packIntoZip(rendered);
      const filePath = join(exportsDir, "pdf.zip");
      await writeFile(filePath, zipBytes);
      return {
        filePath,
        contentType: "application/zip",
        filename: `${input.projectName}-pdf.zip`,
        sizeBytes: zipBytes.byteLength,
        metadata: {
          kind: scan.kind,
          page_count: rendered.length,
          format: "zip",
          paper: input.options.size ?? "a4",
          orientation: input.options.orientation ?? "portrait",
        },
      };
    }

    const merged = rendered.length === 1 ? rendered[0]!.bytes : await mergeIntoSinglePdf(rendered);
    const filePath = join(exportsDir, "pdf.pdf");
    await writeFile(filePath, merged);
    return {
      filePath,
      contentType: "application/pdf",
      filename: `${input.projectName}.pdf`,
      sizeBytes: merged.byteLength,
      metadata: {
        kind: scan.kind,
        page_count: rendered.length,
        paper: input.options.size ?? "a4",
        orientation: input.options.orientation ?? "portrait",
      },
    };
  } finally {
    clearTimeout(jobDeadline);
    input.signal.removeEventListener("abort", onCallerAbort);
    await browser.close().catch(() => {});
  }
}

const pdfRenderer: ExportRenderer = { format: "pdf", render: renderPdf };

registerRenderer(pdfRenderer);

export { pdfRenderer };
