/**
 * Presentation PDF export service.
 *
 * Extracted from the route handler so business logic lives in its own module
 * and the route stays a thin request parser / response shaper. Hard-to-unit-test
 * pieces (Chromium lifecycle, page render loop) are isolated from pure helpers
 * (cache filename, freshness check, semaphore) so the pure ones can be tested
 * directly.
 *
 * Notes:
 * - Uses `playwright-core` chromium (already pulled in for screenshots/MCP).
 * - Per-process semaphore bounds concurrent browser contexts so a burst of
 *   export requests cannot exhaust the pool. Prod enforcement lives in queues.
 * - Footer is injected via Chromium's `displayHeaderFooter` so it renders
 *   regardless of whether the slide HTML includes one.
 * - Gotcha #3 — the route runs inside the main `Bun.serve()` (idleTimeout 255).
 *   The total-job deadline keeps render wall-time under that ceiling.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import type { Browser } from "playwright-core";
import { buildSiteManifest } from "@/artifact-manifest/manifest.ts";
import type { PgPool } from "@/db/pool.ts";
import type { PresentationAspectRatio, PresentationManifestSlide, SiteManifest } from "@/shared/index.ts";
import { ARTIFACT_PATHS, isValidUUID } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { createArtifactDiskServer } from "@/tools/browser/artifact-disk-server.ts";
import { openConfinedContext } from "@/tools/browser/egress-guard.ts";
import { launchHeadlessChromium } from "@/tools/playwright-launch.ts";

const log = createLogger("presentation-pdf");

const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

// ---------------------------------------------------------------------------
// Cache (pure — unit-testable against a temp dir)
// ---------------------------------------------------------------------------

/**
 * Cache key encodes the slide set the PDF was built from. When the user has
 * more slides ready than the cached PDF contains, we skip the stale file and
 * rebuild. Bug v26: the old `presentation.pdf` served a 1-slide PDF forever
 * because mtime alone didn't detect "manifest grew new ready slides since
 * cache-write." Embedding the slide signature in the filename makes that
 * invariant explicit — a different slide set → a different filename.
 */
export function pdfCacheFilename(slides: PresentationManifestSlide[]): string {
  if (slides.length === 0) return "presentation-empty.pdf";
  const signature = JSON.stringify(
    slides.map((s) => ({
      index: s.index,
      path: s.path,
      status: s.status,
    })),
  );
  const hash = createHash("sha256").update(signature).digest("hex").slice(0, 16);
  return `presentation-${slides.length}-${hash}.pdf`;
}

/**
 * Cached-PDF lookup. Returns the bytes only when the cache corresponds to the
 * EXACT set of currently-ready slides (cache filename embeds the slide set),
 * AND no slide's HTML is newer than the PDF itself.
 *
 * Two invariants protect against stale output:
 *   1. Slide-set signature in the filename — manifest grows a new ready slide
 *      → new filename → cache miss → regen.
 *   2. Per-slide mtime — any slide was re-rendered (revision) → cache miss
 *      → regen.
 */
export async function readCachedPdfIfFresh(runId: string, slides: PresentationManifestSlide[]): Promise<Buffer | null> {
  if (!isValidUUID(runId)) return null;
  const runDir = resolve(join(ARTIFACTS_DIR, runId));
  if (!runDir.startsWith(`${ARTIFACTS_DIR}/`)) return null;
  const pdfPath = join(runDir, pdfCacheFilename(slides));
  try {
    const pdfStat = await stat(pdfPath);
    for (const slide of slides) {
      if (!slide.path || slide.path.startsWith("/")) continue; // absolute paths = cross-run fallback, skip freshness check
      const slidePath = resolve(join(runDir, slide.path));
      if (!slidePath.startsWith(`${runDir}/`)) continue; // defense against traversal
      try {
        const s = await stat(slidePath);
        if (s.mtimeMs > pdfStat.mtimeMs) return null; // slide newer than PDF → stale
      } catch {
        // Slide's HTML missing though manifest says ready — force regen.
        return null;
      }
    }
    return await readFile(pdfPath);
  } catch {
    return null;
  }
}

export async function writeCachedPdf(runId: string, slides: PresentationManifestSlide[], pdf: Buffer): Promise<void> {
  if (!isValidUUID(runId)) return;
  const runDir = resolve(join(ARTIFACTS_DIR, runId));
  if (!runDir.startsWith(`${ARTIFACTS_DIR}/`)) return;
  const currentFilename = pdfCacheFilename(slides);
  try {
    // Evict stale cache files before writing so the run dir doesn't accumulate
    // one PDF per unique slide set across all revisions.
    const entries = await readdir(runDir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (entry.startsWith("presentation-") && entry.endsWith(".pdf") && entry !== currentFilename) {
        await unlink(join(runDir, entry)).catch(() => {});
      }
    }
    await writeFile(join(runDir, currentFilename), pdf);
  } catch (err) {
    log.warn("PDF cache write failed", { run_id: runId, error: String(err) });
  }
}

// ---------------------------------------------------------------------------
// Semaphore (pure — unit-testable)
// ---------------------------------------------------------------------------

/** Per-process concurrent export cap. Production should use a proper per-team limit. */
export const MAX_CONCURRENT_EXPORTS = 2;

/** Factory so tests can spin up isolated semaphores without fighting the
 *  module-scoped singleton in the service. */
export function createExportSemaphore(maxConcurrent: number = MAX_CONCURRENT_EXPORTS): {
  acquire: (signal?: AbortSignal) => Promise<void>;
  release: () => void;
  active: () => number;
  waiting: () => number;
} {
  let active = 0;
  interface Waiter {
    resolve: () => void;
    reject: (reason: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }
  const queue: Waiter[] = [];
  return {
    async acquire(signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Export admission aborted", "AbortError");
      if (active < maxConcurrent) {
        active += 1;
        return;
      }
      await new Promise<void>((resolveWait, rejectWait) => {
        const waiter: Waiter = { resolve: resolveWait, reject: rejectWait, signal };
        if (signal) {
          waiter.onAbort = () => {
            const index = queue.indexOf(waiter);
            if (index >= 0) queue.splice(index, 1);
            rejectWait(signal.reason ?? new DOMException("Export admission aborted", "AbortError"));
          };
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }
        queue.push(waiter);
      });
    },
    release(): void {
      active = Math.max(0, active - 1);
      const next = queue.shift();
      if (next) {
        if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
        active += 1;
        next.resolve();
      }
    },
    active: () => active,
    waiting: () => queue.length,
  };
}

/** One process-wide admission cap shared by every Chromium-backed export route. */
export const sharedExportSemaphore = createExportSemaphore();

// ---------------------------------------------------------------------------
// Chromium singleton
// ---------------------------------------------------------------------------

let sharedBrowser: Browser | null = null;
let inFlightLaunch: Promise<Browser> | null = null;

/**
 * Reviewer-A Fix D: a check-then-launch pattern was racing under concurrency.
 * Two near-simultaneous export requests would both see `isConnected() === false`
 * and each `chromium.launch()` a fresh browser — the second replaced the first
 * in `sharedBrowser`, leaving the first as an un-closable orphan Chromium.
 * The in-flight promise ensures all concurrent callers await the same launch.
 */
async function getBrowser(): Promise<Browser> {
  if (sharedBrowser?.isConnected()) return sharedBrowser;
  if (inFlightLaunch) return inFlightLaunch;
  inFlightLaunch = launchHeadlessChromium()
    .then((browser) => {
      sharedBrowser = browser;
      return browser;
    })
    .finally(() => {
      inFlightLaunch = null;
    });
  return inFlightLaunch;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function pageDimensionsForAspect(aspect: PresentationAspectRatio): { width: string; height: string } {
  // Inches — 13.333 × 7.5 is the canonical PowerPoint 16:9 page size.
  if (aspect === "16:9") return { width: "13.333in", height: "7.5in" };
  return { width: "7.5in", height: "13.333in" };
}

/**
 * Reviewer-A Fix E: cap total job wall time.
 * Worst case without a cap is per-slide 45s × 30 slides = 22.5 min, which blows
 * past Bun.serve `idleTimeout: 255` and drops the socket. The semaphore slot
 * would then stay held until the zombie finishes, queuing every next caller
 * behind it. 200s keeps the whole job inside the Bun socket window with
 * headroom for PDF merge. When exceeded we abort further page renders and
 * return what we have (caller retries are cheap after cache warm).
 */
export const PDF_TOTAL_JOB_TIMEOUT_MS = 200_000;
const PER_SLIDE_TIMEOUT_MS = 45_000;
const PER_SLIDE_SETTLE_MS = 200;

/** A slide path borrowed from another run: `/artifacts/<runId>/...`, or the `/api/artifacts/...` form the manifest emits for a parent fallback. */
const BORROWED_SLIDE_PATH = /^\/(?:api\/)?artifacts\/([^/]+)\//;
const BORROWED_SLIDE_PREFIX = /^\/(?:api\/)?artifacts\//;

/**
 * Where one manifest slide is read from and the base URL its relative assets resolve against. A run-relative
 * path stays in this run; an absolute `/artifacts/<run>/…` or `/api/artifacts/<run>/…` path is a slide borrowed
 * from a parent run. Null when the resolved file would fall outside the artifacts root.
 */
export function presentationSlideSource(
  runId: string,
  slidePath: string,
  origin: string,
  artifactsDir: string = ARTIFACTS_DIR,
): { diskPath: string; baseUrl: string } | null {
  const borrowed = slidePath.startsWith("/");
  const diskPath = borrowed
    ? resolve(join(artifactsDir, slidePath.replace(BORROWED_SLIDE_PREFIX, "")))
    : resolve(join(artifactsDir, runId, slidePath));
  if (!diskPath.startsWith(`${artifactsDir}/`)) return null;
  const baseUrl = borrowed
    ? new URL(slidePath.replace(BORROWED_SLIDE_PREFIX, "/artifacts/"), origin).toString()
    : new URL(`/artifacts/${runId}/${slidePath}`, origin).toString();
  return { diskPath, baseUrl };
}

/**
 * The artifact routes this deck's slides live under: its own run plus any run a
 * slide borrows through an absolute `/artifacts/{runId}/...` path (cross-run
 * parent fallback). These are the only internal prefixes the PDF render may load.
 */
export function presentationArtifactPrefixes(
  runId: string,
  slides: readonly Pick<PresentationManifestSlide, "path">[],
  originForInternalFetch: string,
): string[] {
  const prefixes = new Set([new URL(`/artifacts/${runId}/`, originForInternalFetch).href]);
  for (const slide of slides) {
    const borrowedRun = BORROWED_SLIDE_PATH.exec(slide.path)?.[1];
    if (borrowedRun) prefixes.add(new URL(`/artifacts/${borrowedRun}/`, originForInternalFetch).href);
  }
  return [...prefixes];
}

export async function renderPresentationPdf(
  runId: string,
  slides: PresentationManifestSlide[],
  aspect: PresentationAspectRatio,
  originForInternalFetch: string,
): Promise<Buffer> {
  const jobAbort = new AbortController();
  const jobDeadline = setTimeout(() => jobAbort.abort(new Error("PDF total-job timeout")), PDF_TOTAL_JOB_TIMEOUT_MS);
  const browser = await getBrowser();
  const { context, guard } = await openConfinedContext(
    browser,
    { viewport: { width: 1920, height: 1080 } },
    {
      allowedInternalPrefixes: presentationArtifactPrefixes(runId, slides, originForInternalFetch),
      serveAllowedInternal: createArtifactDiskServer(),
    },
  );
  try {
    const buffers: Buffer[] = [];
    const { width, height } = pageDimensionsForAspect(aspect);
    for (const slide of slides) {
      if (jobAbort.signal.aborted) {
        log.warn("PDF total-job timeout; returning slides rendered so far", {
          run_id: runId,
          rendered: buffers.length,
          total: slides.length,
          timeout_ms: PDF_TOTAL_JOB_TIMEOUT_MS,
        });
        break;
      }
      const page = await context.newPage();
      // Read HTML from disk to avoid the artifact auth wall (Playwright has no
      // session token, so page.goto() gets a 401 → JSON error renders in PDF).
      // Absolute paths (cross-run parent fallback) are served relative to the
      // artifacts root, not the current run dir.
      let slideHtml: string;
      const source = presentationSlideSource(runId, slide.path, originForInternalFetch);
      if (!source) {
        log.warn("Slide path escapes the artifacts root; skipping slide in PDF", {
          run_id: runId,
          slide_index: slide.index,
        });
        await page.close();
        continue;
      }
      const slideDiskPath = source.diskPath;
      const slideBaseUrl = source.baseUrl;
      try {
        slideHtml = await readFile(slideDiskPath, "utf-8");
      } catch (err) {
        log.warn("Slide HTML missing on disk; skipping slide in PDF", {
          run_id: runId,
          slide_index: slide.index,
          disk_path: slideDiskPath,
          error: String(err),
        });
        await page.close();
        continue;
      }
      // Inject <base href> so relative asset URLs resolve against the artifact origin
      // (Playwright's setContent() has no baseURL option).
      const baseTag = `<base href="${slideBaseUrl}">`;
      const htmlWithBase = /<head[^>]*>/i.test(slideHtml)
        ? slideHtml.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`)
        : `${baseTag}${slideHtml}`;
      try {
        await page.setContent(htmlWithBase, {
          waitUntil: "networkidle",
          timeout: PER_SLIDE_TIMEOUT_MS,
        });
      } catch (err) {
        log.warn("Slide setContent failed; skipping slide in PDF", {
          run_id: runId,
          slide_index: slide.index,
          error: String(err),
        });
        await page.close();
        continue;
      }

      // Give any fonts + images a moment to stabilize before capture.
      await page.evaluate(() => document.fonts.ready.catch(() => undefined));
      await new Promise((r) => setTimeout(r, PER_SLIDE_SETTLE_MS));

      const pdfBuffer = await page.pdf({
        width,
        height,
        printBackground: true,
        margin: { top: "0", right: "0", bottom: "0.4in", left: "0" },
        displayHeaderFooter: true,
        headerTemplate: "<span></span>",
        footerTemplate: `
          <div style="font-family: -apple-system, system-ui, sans-serif; font-size: 9px; color: #777; width: 100%; text-align: center; padding: 0 24px;">
            <span>Slide <span class="pageNumber"></span> of <span class="totalPages"></span></span>
            <span style="margin-left: 24px;">Made with Awesomic</span>
          </div>`,
      });
      await page.close();
      buffers.push(Buffer.from(pdfBuffer));
    }

    if (buffers.length === 0) {
      throw new Error("No slides rendered to PDF");
    }
    // The PDF is what the user downloads; a slide that reached an internal
    // address must not ship it.
    await guard.assertClean();

    if (buffers.length === 1) {
      return buffers[0]!;
    }

    // Proper multi-page merge via pdf-lib. The previous `Buffer.concat` path
    // produced a file that most browsers happened to render correctly (two
    // `%%EOF` blocks back-to-back are tolerated) but macOS Preview / some
    // third-party PDF viewers only showed the first document — which is what
    // the user saw as "PDF downloads only 1 slide" (bug v26). pdf-lib copies
    // page objects into one container PDF, so every reader sees all N pages.
    const merged = await PDFDocument.create();
    for (const buf of buffers) {
      const src = await PDFDocument.load(buf);
      const pages = await merged.copyPages(src, src.getPageIndices());
      for (const p of pages) merged.addPage(p);
    }
    return Buffer.from(await merged.save());
  } finally {
    clearTimeout(jobDeadline);
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Manifest lookup
// ---------------------------------------------------------------------------

export function getInternalServerOrigin(): string {
  const port = process.env.PORT || "3000";
  return `http://127.0.0.1:${port}`;
}

export async function readPresentationManifest(runId: string, pool?: PgPool): Promise<SiteManifest | null> {
  const manifest = await buildSiteManifest(runId, pool);
  return manifest?.artifact_type === "presentation" ? manifest : null;
}

// ---------------------------------------------------------------------------
// Top-level service entry point
// ---------------------------------------------------------------------------

export type PdfExportResult =
  | { ok: true; pdf: Buffer; cacheHit: boolean }
  | { ok: false; reason: "not_found" | "no_ready_slides" | "render_failed"; detail?: string };

/**
 * End-to-end export orchestration. Route handlers call this and shape the
 * HTTP response; all the "what to do" lives here so the thin route stays thin.
 */
export async function exportPresentationPdf(runId: string, pool?: PgPool): Promise<PdfExportResult> {
  if (!isValidUUID(runId)) return { ok: false, reason: "not_found" };

  const origin = getInternalServerOrigin();
  const manifest = await readPresentationManifest(runId, pool);
  const readySlides = (manifest?.slides ?? []).filter(
    (slide): slide is PresentationManifestSlide => slide.status === "ready",
  );
  if (!manifest || manifest.artifact_type !== "presentation") {
    return { ok: false, reason: "not_found" };
  }
  if (readySlides.length === 0) {
    return { ok: false, reason: "no_ready_slides" };
  }

  // Fast path: serve the disk-cached PDF when every ready slide's HTML is
  // older than the cache. This turns the ~10s Playwright pass into a flat
  // file read on repeat downloads. First-run (cold cache) still pays the
  // full cost; post-revision regens invalidate only when the changed slide
  // is newer than the PDF.
  const cached = await readCachedPdfIfFresh(runId, readySlides);
  if (cached) {
    return { ok: true, pdf: cached, cacheHit: true };
  }

  await sharedExportSemaphore.acquire();
  try {
    const pdf = await renderPresentationPdf(runId, readySlides, manifest.aspect_ratio ?? "16:9", origin);
    // Persist to disk so repeat downloads are instant. Fire-and-forget — the
    // response ships with the freshly-rendered bytes even if the cache write
    // fails.
    void writeCachedPdf(runId, readySlides, pdf);
    return { ok: true, pdf, cacheHit: false };
  } catch (err) {
    log.error("PDF export failed", { run_id: runId, error: String(err) });
    return { ok: false, reason: "render_failed", detail: String(err) };
  } finally {
    sharedExportSemaphore.release();
  }
}
