/**
 * Artifact-directory scanner — shared across renderers.
 *
 * Determines what HTML files an export should include and how to name them
 * in the output. Two consumers today: zip.ts (multi-file archive) and
 * pdf.ts (multi-page PDF). standalone_html will reuse the single-page path.
 *
 * Source of truth precedence:
 *   1. `selectedPhases` hint (route queries the steps table for completed
 *      ui_designer / revision_editor / lp_designer steps — skipped variants
 *      are excluded so a `ui_design_v0/v1/v2` run only exports the picked
 *      one). When provided, this is authoritative.
 *   2. Filesystem walk fallback. Used when no hint is supplied (tests, or
 *      runs without a steps table — never expected in prod).
 *
 * The detection logic is intentionally narrower than `manifest.ts`: exports
 * only need "which HTML files + what to call them in the output". If a future
 * renderer needs full manifest parity (slide-order sidecars, parent-chain
 * fallback for partial revisions), promote `manifest.ts::scanRun` to the
 * shared helper instead of growing this file.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACT_PHASE_PREFIX, ARTIFACT_PHASE_RE } from "@/artifact-phase-names.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { resolveEntryHtml } from "./resolve.ts";

const PRESENTATION_SLIDE_RE = ARTIFACT_PHASE_RE.PRESENTATION_SLIDE;
const MULTI_PAGE_PREFIXES = [ARTIFACT_PHASE_PREFIX.REVISION_EDIT_PAGE, ARTIFACT_PHASE_PREFIX.UI_DESIGN_PAGE] as const;
const SINGLE_PAGE_PHASES = ["ui_design", "polish", "revision_edit"] as const;
/** Variant phases from legacy landing-page runs with variations: `ui_design_vN`. */
const VARIANT_PHASE_RE = /^ui_design_v\d+$/;

/**
 * Thrown by html-shaped renderers (zip / standalone_html / claude-code-handoff)
 * when the run produced no HTML artifacts — typically a native-PPTX run that
 * wrote `slide.json` files instead. The route maps this to HTTP 422 (instead
 * of an opaque 500) so the UI can show a meaningful error.
 */
export class NoHtmlArtifactError extends Error {
  readonly code = "no_html_artifact" as const;
  constructor(message = "No HTML artifacts found to export — this run produced PPTX-only artifacts") {
    super(message);
    this.name = "NoHtmlArtifactError";
  }
}

export type ExportArtifactKind = "landing_page" | "site" | "presentation";

export interface ExportArtifactEntry {
  /** Canonical filename inside the export output (zip path / PDF page label). */
  outputName: string;
  /** Absolute path on disk to read HTML from. */
  htmlPath: string;
  /** Phase directory the HTML lives in — used to resolve sibling assets. */
  phaseDir: string;
  /** For presentations, the 1-based slide index. */
  slideIndex?: number;
  /** Page slug (for sites) or "index" (single page). */
  slug?: string;
}

export interface ExportArtifactScan {
  kind: ExportArtifactKind;
  entries: ExportArtifactEntry[];
}

async function listSubdirs(parent: string): Promise<string[]> {
  try {
    const entries = await readdir(parent, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

export interface ScanOptions {
  /**
   * Authoritative phase list (steps with status='completed' and a UI/revision
   * role). When provided, scan filters to this set so skipped variants are
   * excluded. When omitted, scan walks the filesystem.
   */
  selectedPhases?: string[];
}

/**
 * Walk the run directory and group entries by export kind. Returns null when
 * the run produced no usable HTML — caller surfaces the user-facing error.
 */
export async function scanArtifactsForExport(
  runDir: string,
  options: ScanOptions = {},
): Promise<ExportArtifactScan | null> {
  const dirPhases = await listSubdirs(runDir);
  if (dirPhases.length === 0) return null;

  // Source of phases: hint > filesystem. Hint excludes skipped variants.
  const hint = options.selectedPhases?.filter((p) => dirPhases.includes(p));
  const phases = hint && hint.length > 0 ? hint : dirPhases;

  // 1. Presentations — slide phases come first because they share the `ui_design_` prefix.
  const slidePhases = phases.filter((p) => PRESENTATION_SLIDE_RE.test(p)).sort();
  if (slidePhases.length > 0) {
    const entries: ExportArtifactEntry[] = [];
    for (const phase of slidePhases) {
      const match = PRESENTATION_SLIDE_RE.exec(phase);
      const idx = match ? Number.parseInt(match[1] ?? "", 10) : NaN;
      if (!Number.isFinite(idx) || idx < 1) continue;
      const entry = resolveEntryHtml(runDir, phase);
      if (!entry) continue;
      entries.push({
        outputName: `slide_${String(idx).padStart(2, "0")}.html`,
        htmlPath: entry.htmlPath,
        phaseDir: join(runDir, phase),
        slideIndex: idx,
      });
    }
    if (entries.length > 0) return { kind: "presentation", entries };
  }

  // 2. Multi-page sites — revision_edit_p_* shadows ui_design_p_*.
  const pageBySlug = new Map<string, ExportArtifactEntry>();
  for (const prefix of MULTI_PAGE_PREFIXES) {
    for (const phase of phases.filter((p) => p.startsWith(prefix))) {
      const slug = phase.slice(prefix.length);
      if (!slug || pageBySlug.has(slug)) continue;
      const entry = resolveEntryHtml(runDir, phase);
      if (!entry) continue;
      const fileName = slug === "index" ? ARTIFACT_PATHS.INDEX_HTML : `${slug}.html`;
      pageBySlug.set(slug, {
        outputName: fileName,
        htmlPath: entry.htmlPath,
        phaseDir: join(runDir, phase),
        slug,
      });
    }
  }
  if (pageBySlug.size > 0) {
    return { kind: "site", entries: Array.from(pageBySlug.values()) };
  }

  // 3. Single-page landing — try canonical phases first, then variants.
  //    For variant runs (`ui_design_v\d+`), the route's hint already filtered
  //    to the selected variant; without a hint we fall back to the lowest-
  //    numbered variant which is a deterministic choice.
  for (const phaseName of SINGLE_PAGE_PHASES) {
    if (!phases.includes(phaseName)) continue;
    const entry = resolveEntryHtml(runDir, phaseName);
    if (!entry) continue;
    return {
      kind: "landing_page",
      entries: [
        {
          outputName: ARTIFACT_PATHS.INDEX_HTML,
          htmlPath: entry.htmlPath,
          phaseDir: join(runDir, phaseName),
          slug: "index",
        },
      ],
    };
  }

  const variantPhases = phases.filter((p) => VARIANT_PHASE_RE.test(p)).sort();
  for (const phase of variantPhases) {
    const entry = resolveEntryHtml(runDir, phase);
    if (!entry) continue;
    return {
      kind: "landing_page",
      entries: [
        {
          outputName: ARTIFACT_PATHS.INDEX_HTML,
          htmlPath: entry.htmlPath,
          phaseDir: join(runDir, phase),
          slug: "index",
        },
      ],
    };
  }

  return null;
}
