/**
 * Materialize native-PPTX `slide.json` files into sibling `index.html` files
 * so the HTML-shaped export renderers (PDF, pptx_screens, zip,
 * standalone_html) work for native-PPTX runs without modification.
 *
 * Idempotent — skips when index.html already exists in the phase dir. Safe
 * to call multiple times (each export retry).
 *
 * Tested in `__tests__/materialize-slide-html.test.ts`.
 */

import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACT_PHASE_RE } from "@/artifact-phase-names.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { inlineSlideImages } from "./inline-slide-images.ts";
import type { SlideSpec } from "./pptx-sidecar-client.ts";
import { slideSpecToHtml } from "./slide-spec-to-html.ts";

const log = createLogger("materialize-slide-html");

const PRESENTATION_SLIDE_RE = ARTIFACT_PHASE_RE.PRESENTATION_SLIDE;

async function fileExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

/**
 * Returns true when `htmlPath` exists AND is at least as fresh as `jsonPath`.
 * If `slide.json` was regenerated (slide regen, comment revision) and the
 * sibling `index.html` predates it, the materialised HTML is stale — caller
 * must rewrite. Falls back to "fresh enough" only when both stat calls
 * succeed; missing file → not fresh.
 */
async function htmlIsFresh(htmlPath: string, jsonPath: string): Promise<boolean> {
  try {
    const [htmlStat, jsonStat] = await Promise.all([stat(htmlPath), stat(jsonPath)]);
    if (!htmlStat.isFile() || !jsonStat.isFile()) return false;
    return htmlStat.mtimeMs >= jsonStat.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * Walk every `ui_design_presentations_p_slide_NN` phase under runDir. For
 * each phase that has `slide.json` but no `index.html`, render the
 * SlideSpec to a standalone HTML doc and write it next to the spec.
 *
 * Returns the count of newly-materialized slides — useful for log
 * provenance ("0 means it was already done"). Quietly skips on bad JSON
 * so a single broken slide doesn't block the rest of the deck.
 *
 * `selectedPhases` (optional): when provided, only materialize phases in
 * the allowlist. Mirrors the contract of `scanArtifactsForExport` so a
 * skipped variant doesn't get materialized as a side effect.
 */
export async function materializeSlideSpecsAsHtml(
  runDir: string,
  selectedPhases?: string[],
): Promise<{ written: number; skipped: number }> {
  let entries: string[] = [];
  try {
    const dirEntries = await readdir(runDir, { withFileTypes: true });
    entries = dirEntries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return { written: 0, skipped: 0 };
  }

  const phaseAllowlist = selectedPhases ? new Set(selectedPhases) : null;
  const slidePhases = entries
    .filter((p) => PRESENTATION_SLIDE_RE.test(p))
    .filter((p) => (phaseAllowlist ? phaseAllowlist.has(p) : true))
    .sort();

  let written = 0;
  let skipped = 0;
  for (const phase of slidePhases) {
    const phaseDir = join(runDir, phase);
    const jsonPath = join(phaseDir, "slide.json");
    const htmlPath = join(phaseDir, ARTIFACT_PATHS.INDEX_HTML);

    if (!(await fileExists(jsonPath))) {
      // No native spec → nothing to materialize. HTML may already exist
      // from the legacy pipeline; either way this isn't our problem.
      skipped++;
      continue;
    }
    if (await htmlIsFresh(htmlPath, jsonPath)) {
      // Already materialized AND newer than slide.json — safe to reuse.
      // When slide.json was regenerated (slide regen / comment revision)
      // the sibling index.html is older, so we re-render it below to
      // avoid the export pipeline shipping stale bytes.
      skipped++;
      continue;
    }

    let spec: SlideSpec;
    try {
      const raw = await readFile(jsonPath, "utf8");
      spec = JSON.parse(raw) as SlideSpec;
    } catch (err) {
      log.warn("materialize: bad slide.json — skipping", {
        phase,
        error: err instanceof Error ? err.message : String(err),
      });
      skipped++;
      continue;
    }

    try {
      // Inline images as data URLs BEFORE rendering. The HTML screenshot
      // pipeline (pptx-screens.ts) uses Playwright `waitUntil: "networkidle"`,
      // which serializes the wait on each image fetch through the worker's
      // /artifacts/ route. With 10 slides × 4 images that turned a quick
      // export into a ~30s+ stall. Embedding base64 sidesteps the network
      // entirely — `setContent` returns as soon as the HTML parses.
      const inlined = await inlineSlideImages(spec, phaseDir);
      const html = slideSpecToHtml(inlined);
      await writeFile(htmlPath, html, "utf8");
      written++;
      log.debug("materialize: wrote index.html", { phase, bytes: html.length });
    } catch (err) {
      log.warn("materialize: write failed — skipping", {
        phase,
        error: err instanceof Error ? err.message : String(err),
      });
      skipped++;
    }
  }

  if (written > 0) {
    log.info("Materialized native-PPTX slides as HTML", {
      run_dir: runDir,
      written,
      skipped,
    });
  }
  return { written, skipped };
}
