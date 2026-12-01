/**
 * PPTX (editable) renderer — Playwright DOM walk → JSON spec → Python sidecar.
 *
 * Presentations only. The route guards `scan.kind === "presentation"` before
 * dispatch; this file assumes that invariant.
 *
 * Output: artifacts/{runId}/exports/pptx-editable.pptx — every slide a real
 * PPT slide, every text a real text box, every image a real Picture shape
 * (editable in PowerPoint / Keynote / Google Slides).
 *
 * Hard-fail semantics: on parse failure or sidecar unavailability, surface
 * the discrete error code via the route handler. No fallback to screenshots —
 * presentations should be complete + editable on download.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { createLogger } from "@/shared/logger.ts";
import { launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import { inlineSlideImages, newBudgetCounter } from "../inline-slide-images.ts";
import { collectNativeSlideSpecs, hasNativeSlideSpecs } from "../native-pptx-collector.ts";
import { renderPptx, type SlideSpec } from "../pptx-sidecar-client.ts";
import { registerRenderer } from "../registry.ts";
import { phaseSegment, runArtifactsPrefix, TOTAL_JOB_TIMEOUT_MS } from "../renderer-helpers.ts";
import { NoHtmlArtifactError, scanArtifactsForExport } from "../scan.ts";
import { buildSlideSpec } from "../slide-spec-builder.ts";
import type { ExportRenderer, ExportRenderInput, ExportRenderResult } from "../types.ts";
import { PptxRequiresPresentationError } from "./pptx-errors.ts";

const log = createLogger("export-pptx");

export { PptxRequiresPresentationError };

async function renderPptxEditable(input: ExportRenderInput): Promise<ExportRenderResult> {
  const jobAbort = new AbortController();
  const jobDeadline = setTimeout(() => jobAbort.abort(), TOTAL_JOB_TIMEOUT_MS);

  if (input.signal.aborted) jobAbort.abort();
  const onCallerAbort = () => jobAbort.abort();
  input.signal.addEventListener("abort", onCallerAbort, { once: true });

  try {
    // Native path: did the run produce slide.json files?
    // (true when role was ui_designer_presentations_pptx — format=pptx).
    if (await hasNativeSlideSpecs(input.artifactRoot, input.selectedPhases)) {
      return await renderFromNativeSpecs(input, jobAbort.signal);
    }

    // Legacy DOM-walk path for HTML-generated presentations.
    return await renderFromHtml(input, jobAbort.signal);
  } finally {
    clearTimeout(jobDeadline);
    input.signal.removeEventListener("abort", onCallerAbort);
  }
}

async function renderFromNativeSpecs(input: ExportRenderInput, signal: AbortSignal): Promise<ExportRenderResult> {
  const rawSlides = await collectNativeSlideSpecs(input.artifactRoot, input.selectedPhases);

  // Inline image data URLs per-slide. Each slide's relative `images/...` src
  // resolves against its own phase dir on disk. The sidecar's _add_image
  // path only accepts data: URLs (network-isolated by design), so this is
  // mandatory — without it, every image silently drops and the user sees
  // a deck with text but no pictures. Each NativeSlide carries its own
  // phase so we never drift on missing-slide.json runs.
  const budget = newBudgetCounter();
  const slides: SlideSpec[] = [];
  for (const { phase, spec } of rawSlides) {
    const phaseDir = join(input.artifactRoot, phase);
    const inlined = await inlineSlideImages(spec, phaseDir, budget);
    slides.push(inlined);
  }

  log.info("pptx native slide specs collected", {
    run_id: input.runId,
    slide_count: slides.length,
    total_elements: slides.reduce((acc, s) => acc + s.elements.length, 0),
    image_count: slides.reduce(
      (acc, s) => acc + s.elements.filter((e) => (e as { type?: unknown }).type === "image").length,
      0,
    ),
    path: "native",
  });
  const pptxBytes = await renderPptx({ slides }, signal);

  const exportsDir = join(input.artifactRoot, "exports");
  await mkdir(exportsDir, { recursive: true });
  const filePath = join(exportsDir, "pptx-editable.pptx");
  await writeFile(filePath, pptxBytes);

  return {
    filePath,
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    filename: `${input.projectName}.pptx`,
    sizeBytes: pptxBytes.byteLength,
    metadata: {
      kind: "presentation",
      slide_count: slides.length,
      format: "editable",
      source: "native",
    },
  };
}

async function renderFromHtml(input: ExportRenderInput, signal: AbortSignal): Promise<ExportRenderResult> {
  const scan = await scanArtifactsForExport(input.artifactRoot, { selectedPhases: input.selectedPhases });
  if (!scan) throw new NoHtmlArtifactError();
  if (scan.kind !== "presentation") {
    throw new PptxRequiresPresentationError();
  }

  const browser = await launchHeadlessChromium();

  try {
    const slides = await buildAllSlideSpecs(browser, input, scan.entries, signal);
    if (slides.length === 0) {
      throw new Error("No slides extracted from presentation HTML");
    }

    log.info("pptx slide specs ready (DOM walk)", {
      run_id: input.runId,
      slide_count: slides.length,
      total_elements: slides.reduce((acc, s) => acc + s.elements.length, 0),
      path: "dom_walk",
    });

    const pptxBytes = await renderPptx({ slides }, signal);

    const exportsDir = join(input.artifactRoot, "exports");
    await mkdir(exportsDir, { recursive: true });
    const filePath = join(exportsDir, "pptx-editable.pptx");
    await writeFile(filePath, pptxBytes);

    return {
      filePath,
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      filename: `${input.projectName}.pptx`,
      sizeBytes: pptxBytes.byteLength,
      metadata: {
        kind: scan.kind,
        slide_count: slides.length,
        format: "editable",
        source: "dom_walk",
      },
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function buildAllSlideSpecs(
  browser: Browser,
  input: ExportRenderInput,
  entries: ReturnType<typeof scanArtifactsForExport> extends Promise<infer T>
    ? T extends { entries: infer E }
      ? E
      : never
    : never,
  signal: AbortSignal,
): Promise<SlideSpec[]> {
  const out: SlideSpec[] = [];

  // entries is non-null here (caller checked); assert for the type narrow.
  if (!entries) return out;

  for (const entry of entries) {
    if (signal.aborted) {
      log.warn("pptx total-job timeout — returning partial result", {
        run_id: input.runId,
        rendered: out.length,
      });
      break;
    }
    const phaseRel = phaseSegment(input.artifactRoot, entry.phaseDir);
    const allowedInternalPrefix = runArtifactsPrefix(input.runId);
    const spec = await buildSlideSpec(
      browser,
      entry.htmlPath,
      `${allowedInternalPrefix}${phaseRel}/`,
      allowedInternalPrefix,
      input.artifactRoot,
      signal,
    );
    out.push(spec);
  }
  return out;
}

const pptxEditableRenderer: ExportRenderer = {
  format: "pptx_editable",
  render: renderPptxEditable,
};

registerRenderer(pptxEditableRenderer);

export { pptxEditableRenderer };
