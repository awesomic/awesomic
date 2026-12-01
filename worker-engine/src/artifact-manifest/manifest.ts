/**
 * GET /api/artifacts/:runId/manifest.json
 * GET /api/artifacts/:runId/:phase/manifest.json
 *
 * Returns the list of pages present in a run's artifacts — multi-page support.
 * Scans phase directories for *.html files and reports which pages are ready.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ARTIFACT_PHASE, ARTIFACT_PHASE_PREFIX, ARTIFACT_PHASE_RE } from "@/artifact-phase-names.ts";
import type { PgPool } from "@/db/pool.ts";
import type {
  PresentationAspectRatio,
  PresentationFormat,
  PresentationManifestSlide,
  SiteManifest,
  SiteManifestPage,
} from "@/shared/index.ts";
import { ARTIFACT_PATHS, isValidPageSlug, isValidUUID, normalizePageSlug } from "@/shared/index.ts";
import { MAX_PRESENTATION_SLIDE_COUNT } from "@/shared/presentation-constants.ts";

/** Max ancestry depth to walk when building a merged manifest for chained revisions. */
const MAX_PARENT_CHAIN = 5;

const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

// Prefix families: each phase dir name that starts with one of these contributes a page.
// Order matters: revision_edit_p_* is preferred over ui_design_p_* because post-revision
// output lives under revision_edit_p_* and should shadow the original generation.
const MULTI_PAGE_PREFIXES = [ARTIFACT_PHASE_PREFIX.REVISION_EDIT_PAGE, ARTIFACT_PHASE_PREFIX.UI_DESIGN_PAGE] as const;
const SCANNABLE_PHASES = [
  ARTIFACT_PHASE.UI_DESIGN,
  ARTIFACT_PHASE.POLISH,
  ARTIFACT_PHASE.REVISION_EDIT,
  "design",
] as const;

// Presentations: `ui_design_presentations_p_slide_NN` (N = slide index, zero-padded).
const PRESENTATION_SLIDE_RE = ARTIFACT_PHASE_RE.PRESENTATION_SLIDE;

interface ScanResult {
  phase: string;
  pages: Map<string, string>; // slug -> filename
  /** Populated when the run produced presentation slides instead of pages. */
  slides?: Map<number, { path: string; title: string }>;
}

type ManifestRunStatus = "accepted" | "queued" | "running" | "compacting" | "waiting_review" | "completed" | "failed";

interface SlideOrderSidecar {
  order: number[];
  deleted: number[];
  updated_at: number;
}

function isValidSlideIndex(n: unknown): n is number {
  return (
    typeof n === "number" && Number.isFinite(n) && Number.isInteger(n) && n >= 1 && n <= MAX_PRESENTATION_SLIDE_COUNT
  );
}

async function readSlideOrder(runId: string): Promise<SlideOrderSidecar | null> {
  if (!isValidUUID(runId)) return null;
  const path = resolve(join(ARTIFACTS_DIR, runId, "slide-order.json"));
  if (!path.startsWith(`${ARTIFACTS_DIR}/`)) return null;
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const sidecar = parsed as Partial<SlideOrderSidecar>;
    const order = Array.isArray(sidecar.order) ? sidecar.order.filter(isValidSlideIndex) : [];
    const deleted = Array.isArray(sidecar.deleted) ? sidecar.deleted.filter(isValidSlideIndex) : [];
    const updated_at = typeof sidecar.updated_at === "number" ? sidecar.updated_at : 0;
    return { order, deleted, updated_at };
  } catch {
    return null;
  }
}

/**
 * Apply a user-authored slide-order sidecar to a presentation manifest.
 * Exported for unit-testing the ordering logic without a filesystem round-trip.
 */
export function applySlideOrderSidecar(
  slides: PresentationManifestSlide[],
  order: number[],
  deleted: number[],
): PresentationManifestSlide[] {
  const deletedSet = new Set(deleted);
  const kept = slides.filter((s) => !deletedSet.has(s.index));
  if (order.length === 0) return kept;
  const byIndex = new Map(kept.map((s) => [s.index, s]));
  const out: PresentationManifestSlide[] = [];
  const placed = new Set<number>();
  for (const n of order) {
    const s = byIndex.get(n);
    if (s && !placed.has(n)) {
      out.push(s);
      placed.add(n);
    }
  }
  // Append any slides the user didn't explicitly order, in numeric index order,
  // so a newly-landed slide after a reorder still appears (at the tail).
  for (const s of kept) {
    if (!placed.has(s.index)) out.push(s);
  }
  return out;
}

async function listHtmlFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && e.name.endsWith(".html")).map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Native-PPTX slides write a `slide.json` instead of `index.html`. Detection
 * lives next to `listHtmlFiles` so callers in the slide-scanner branch can
 * accept either artifact shape and still produce a valid manifest entry.
 */
async function hasSlideJson(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.some((e) => e.isFile() && e.name === "slide.json");
  } catch {
    return false;
  }
}

async function scanRun(runId: string): Promise<ScanResult | null> {
  const runDir = join(ARTIFACTS_DIR, runId);
  let phaseEntries: Array<{ name: string; isDirectory: () => boolean }> = [];
  try {
    phaseEntries = await readdir(runDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const phases = phaseEntries.filter((e) => e.isDirectory()).map((e) => e.name);

  // Presentations: ui_design_presentations_p_slide_NN — detected BEFORE page prefixes
  // so a presentation run never accidentally matches the ui_design_p_ family.
  const slidePhases = phases.filter((p) => PRESENTATION_SLIDE_RE.test(p));
  if (slidePhases.length > 0) {
    const slides = new Map<number, { path: string; title: string }>();
    for (const phase of slidePhases) {
      const match = PRESENTATION_SLIDE_RE.exec(phase);
      if (!match) continue;
      const idx = Number.parseInt(match[1]!, 10);
      if (!Number.isFinite(idx) || idx < 1) continue;
      const phaseDir = join(runDir, phase);
      const files = await listHtmlFiles(phaseDir);
      if (files.includes(ARTIFACT_PATHS.INDEX_HTML)) {
        slides.set(idx, { path: `${phase}/${ARTIFACT_PATHS.INDEX_HTML}`, title: `Slide ${idx}` });
        continue;
      }
      // Native-PPTX runs write slide.json instead of index.html. Without
      // this branch the manifest treats every native-PPTX slide as
      // "missing", which surfaces in the canvas as a "Missing artifact"
      // black tile + Regenerate button.
      if (await hasSlideJson(phaseDir)) {
        slides.set(idx, { path: `${phase}/slide.json`, title: `Slide ${idx}` });
      }
    }
    if (slides.size > 0) {
      return { phase: "presentations", pages: new Map(), slides };
    }
  }

  // Multi-page phases: merge all ui_design_p_* + revision_edit_p_* into one page set.
  // Revisions shadow originals — if revision_edit_p_about exists, that's the current
  // state of the About page regardless of whether ui_design_p_about also exists.
  const pages = new Map<string, string>();
  let matchedPrefix: string | null = null;

  for (const prefix of MULTI_PAGE_PREFIXES) {
    const matching = phases.filter((p) => p.startsWith(prefix));
    for (const phase of matching) {
      const slug = phase.slice(prefix.length);
      if (!slug) continue;
      // Don't overwrite a slug already captured by a higher-priority prefix (revisions first).
      if (pages.has(slug)) continue;
      const files = await listHtmlFiles(join(runDir, phase));
      if (files.includes(ARTIFACT_PATHS.INDEX_HTML)) {
        pages.set(slug, `${phase}/${ARTIFACT_PATHS.INDEX_HTML}`);
        matchedPrefix = matchedPrefix ?? prefix;
      }
    }
  }

  if (pages.size > 0) {
    return { phase: matchedPrefix ?? "multi_page", pages };
  }

  // Flat multi-page (fallback): {phase}/{slug}.html entries. Prefer ui_design > polish > revision_edit.
  for (const phaseName of SCANNABLE_PHASES) {
    if (!phases.includes(phaseName)) continue;
    const files = await listHtmlFiles(join(runDir, phaseName));
    if (files.length === 0) continue;
    const flatPages = new Map<string, string>();
    for (const f of files) {
      const slug = f.replace(/\.html$/, "");
      if (isValidPageSlug(slug) || slug === "index") {
        flatPages.set(normalizePageSlug(slug), `${phaseName}/${f}`);
      }
    }
    if (flatPages.size > 0) {
      return { phase: phaseName, pages: flatPages };
    }
  }

  return null;
}

async function readRunRow(
  runId: string,
  pool: PgPool,
): Promise<{
  parent_run_id: string | null;
  status: ManifestRunStatus | null;
  payload: unknown;
} | null> {
  try {
    const result: {
      rows: Array<{ parent_run_id: string | null; status?: ManifestRunStatus | null; payload?: unknown }>;
    } = await pool.query(`SELECT parent_run_id, status, payload FROM runs WHERE id = $1`, [runId]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      parent_run_id: row.parent_run_id ?? null,
      status: row.status ?? null,
      payload: row.payload ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Read `runs.payload.presentation.format` from the row's payload column.
 * Bun.sql may return JSONB as either an object (already parsed) or a string —
 * §4 #12 silent-bug guard. Returns undefined when the field is absent or
 * malformed so the manifest can fall back to default.
 */
function extractPresentationFormat(payload: unknown): PresentationFormat | undefined {
  const obj = parseJsonObject(payload);
  if (!obj) return undefined;
  const presentation = parseJsonObject(obj.presentation);
  if (!presentation) return undefined;
  const format = presentation.format;
  return format === "pptx" || format === "html" ? format : undefined;
}

async function readSlidePhaseCount(runId: string, pool: PgPool): Promise<number | undefined> {
  try {
    const row: { rows: Array<{ count: string | number }> } = await pool.query(
      // Mirror of ARTIFACT_PHASE_RE.PRESENTATION_SLIDE in PostgreSQL regex syntax.
      `SELECT COUNT(*)::int AS count FROM steps WHERE run_id = $1 AND phase ~ '^ui_design_presentations_p_slide_[0-9]+$'`,
      [runId],
    );
    const raw = row.rows[0]?.count;
    const count = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "0"), 10);
    if (Number.isFinite(count) && count >= 1 && count <= MAX_PRESENTATION_SLIDE_COUNT) return count;
  } catch {
    // DB blip — caller falls back to what is already on disk.
  }
  return undefined;
}

function normalizePresentationAspectRatio(value: unknown): PresentationAspectRatio | undefined {
  return value === "16:9" || value === "9:16" ? value : undefined;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

async function readPresentationMetadataFromInput(
  runId: string,
  pool: PgPool,
): Promise<{ expectedSlideCount?: number; aspectRatio?: PresentationAspectRatio }> {
  try {
    const result: { rows: Array<{ input: unknown }> } = await pool.query(
      `SELECT input FROM steps WHERE run_id = $1 AND input->'presentation' IS NOT NULL ORDER BY started_at ASC NULLS LAST, phase ASC LIMIT 8`,
      [runId],
    );

    let expectedSlideCount: number | undefined;
    let aspectRatio: PresentationAspectRatio | undefined;

    for (const row of result.rows) {
      const input = parseJsonObject(row.input);
      const presentation = parseJsonObject(input?.presentation);
      if (!presentation) continue;

      const rawSlideCount = presentation.slideCount ?? presentation.slide_count;
      const slideCount =
        typeof rawSlideCount === "number"
          ? Math.floor(rawSlideCount)
          : Number.parseInt(String(rawSlideCount ?? ""), 10);
      if (Number.isInteger(slideCount) && slideCount >= 1 && slideCount <= MAX_PRESENTATION_SLIDE_COUNT) {
        expectedSlideCount = Math.max(expectedSlideCount ?? 0, slideCount);
      }

      const nextAspectRatio = normalizePresentationAspectRatio(presentation.aspectRatio ?? presentation.aspect_ratio);
      if (!aspectRatio && nextAspectRatio) {
        aspectRatio = nextAspectRatio;
      }

      if (expectedSlideCount !== undefined && aspectRatio) break;
    }

    return { expectedSlideCount, aspectRatio };
  } catch {
    return {};
  }
}

async function readPresentationContext(
  runId: string,
  pool: PgPool | undefined,
): Promise<{
  expectedSlideCount?: number;
  aspectRatio?: PresentationAspectRatio;
  runStatus?: ManifestRunStatus | null;
  presentationFormat?: PresentationFormat;
}> {
  if (!pool) return {};

  let currentId: string | null = runId;
  let depth = 0;
  let expectedSlideCount = 0;
  let aspectRatio: PresentationAspectRatio | undefined;
  let runStatus: ManifestRunStatus | null | undefined;
  let presentationFormat: PresentationFormat | undefined;

  while (currentId && depth < MAX_PARENT_CHAIN) {
    const inspectedRunId = currentId;
    depth += 1;
    const metadata = await readPresentationMetadataFromInput(inspectedRunId, pool);
    if (metadata.expectedSlideCount !== undefined) {
      expectedSlideCount = Math.max(expectedSlideCount, metadata.expectedSlideCount);
    }
    if (!aspectRatio && metadata.aspectRatio) {
      aspectRatio = metadata.aspectRatio;
    }
    const count = await readSlidePhaseCount(inspectedRunId, pool);
    if (count !== undefined) expectedSlideCount = Math.max(expectedSlideCount, count);

    const row = await readRunRow(inspectedRunId, pool);
    if (depth === 1) {
      runStatus = row?.status;
      // Format is committed at run creation — only the original run's payload
      // carries it; revision children inherit by walking up. First non-null
      // ancestor wins.
    }
    if (!presentationFormat) {
      const format = extractPresentationFormat(row?.payload);
      if (format) presentationFormat = format;
    }
    currentId = row?.parent_run_id ?? null;
  }

  return {
    expectedSlideCount: expectedSlideCount > 0 ? expectedSlideCount : undefined,
    aspectRatio,
    runStatus,
    ...(presentationFormat !== undefined ? { presentationFormat } : {}),
  };
}

function isTerminalPresentationRun(status: ManifestRunStatus | null | undefined): boolean {
  return status === "completed" || status === "failed";
}

function projectPresentationSlides(
  slidesByIndex: Map<number, { path: string; title: string }> | undefined,
  expectedSlideCount: number | undefined,
  runStatus: ManifestRunStatus | null | undefined,
): PresentationManifestSlide[] {
  const slides = slidesByIndex ?? new Map<number, { path: string; title: string }>();
  const maxExistingIndex = Math.max(0, ...slides.keys());
  const totalSlots = Math.max(maxExistingIndex, expectedSlideCount ?? 0);
  if (totalSlots === 0) return [];

  const missingStatus = isTerminalPresentationRun(runStatus) ? "missing" : "pending";
  const projected: PresentationManifestSlide[] = [];
  for (let i = 1; i <= totalSlots; i++) {
    const existing = slides.get(i);
    if (existing) {
      projected.push({ index: i, title: existing.title, path: existing.path, status: "ready" });
      continue;
    }
    if (expectedSlideCount !== undefined && i <= expectedSlideCount) {
      projected.push({ index: i, title: `Slide ${i}`, path: "", status: missingStatus });
    }
  }
  return projected;
}

/**
 * Walk `parent_run_id` ancestors to fill in any pages the current run doesn't
 * have (partial revisions: only revised pages live in the current run; untouched
 * pages come from the original run).
 *
 * Each ancestor is scanned at most once; we stop once we've accumulated all
 * possible pages or run out of ancestry. Page-path URLs are rewritten to point
 * at the ancestor run so the client fetches the right bytes.
 */
async function mergeWithParentFallback(runId: string, pool: PgPool | undefined, scan: ScanResult): Promise<ScanResult> {
  if (!pool) return scan;

  const mergedPages = new Map(scan.pages);
  const mergedSlides = new Map(scan.slides ?? []);
  let mergedPhase = scan.phase;
  let ancestorId: string | null = runId;
  let depth = 0;

  while (depth < MAX_PARENT_CHAIN) {
    depth += 1;
    const parentRow = await readRunRow(ancestorId, pool);
    const parentId: string | null = parentRow?.parent_run_id ?? null;
    if (!parentId) break;

    const parentScan = await scanRun(parentId);
    if (parentScan) {
      mergedPhase = mergedPhase || parentScan.phase;
      for (const [index, info] of parentScan.slides ?? []) {
        if (mergedSlides.has(index)) continue;
        mergedSlides.set(index, {
          path: `/api/artifacts/${parentId}/${info.path}`,
          title: info.title,
        });
      }
      for (const [slug, relPath] of parentScan.pages) {
        if (mergedPages.has(slug)) continue;
        // Cross-run reference: absolute URL so the client fetches the parent's artifact.
        mergedPages.set(slug, `/api/artifacts/${parentId}/${relPath}`);
      }
    }
    ancestorId = parentId;
  }

  return {
    phase: mergedPhase,
    pages: mergedPages,
    slides: mergedSlides.size > 0 ? mergedSlides : scan.slides,
  };
}

export async function buildSiteManifest(runId: string, pool?: PgPool): Promise<SiteManifest | null> {
  if (!isValidUUID(runId)) return null;
  // Defense-in-depth: reject anything whose canonical path escapes the
  // artifacts root. isValidUUID already prevents ".." / "\0" in the slug, but
  // this guards against future changes to the regex or encoding surprises.
  const resolvedRunDir = resolve(join(ARTIFACTS_DIR, runId));
  if (!resolvedRunDir.startsWith(`${ARTIFACTS_DIR}/`) && resolvedRunDir !== ARTIFACTS_DIR) {
    return null;
  }

  const presentationContext = await readPresentationContext(runId, pool);
  let scan = (await scanRun(runId)) ?? (pool ? { phase: "", pages: new Map<string, string>() } : null);
  if (scan) {
    scan = await mergeWithParentFallback(runId, pool, scan);
  }

  const rawPresentationSlides = projectPresentationSlides(
    scan?.slides,
    presentationContext.expectedSlideCount,
    presentationContext.runStatus,
  );
  const isPresentationManifest =
    rawPresentationSlides.length > 0 || presentationContext.expectedSlideCount !== undefined;
  if (isPresentationManifest) {
    // Walk up the parent chain to find the nearest ancestor with a sidecar so
    // revision runs inherit the user's slide reorder/delete without losing it.
    let sidecar = await readSlideOrder(runId);
    if (!sidecar && pool) {
      let ancestorId: string | null = (await readRunRow(runId, pool))?.parent_run_id ?? null;
      let depth = 0;
      while (ancestorId && !sidecar && depth < MAX_PARENT_CHAIN) {
        sidecar = await readSlideOrder(ancestorId);
        ancestorId = (await readRunRow(ancestorId, pool))?.parent_run_id ?? null;
        depth += 1;
      }
    }
    const slides = sidecar
      ? applySlideOrderSidecar(rawPresentationSlides, sidecar.order, sidecar.deleted)
      : rawPresentationSlides;

    const presentationManifest: SiteManifest = {
      run_id: runId,
      phase: null,
      pages: [],
      artifact_type: "presentation",
      slides,
      aspect_ratio: presentationContext.aspectRatio ?? "16:9",
      ...(presentationContext.expectedSlideCount !== undefined
        ? { expected_slide_count: presentationContext.expectedSlideCount }
        : {}),
      // Default to "html" only when the run row doesn't carry a format —
      // legacy runs predate this field. Anything that wrote slide.json sets
      // format="pptx" via enrichPresentationFromBrief at agent-start.
      presentation_format: presentationContext.presentationFormat ?? "html",
    };
    return presentationManifest;
  }

  if (!scan || scan.pages.size === 0) {
    // Empty manifest — still 200, but pages array empty. The UI can fall back to index.html.
    const empty: SiteManifest = { run_id: runId, phase: null, pages: [], artifact_type: "landing_page" };
    return empty;
  }

  const pages: SiteManifestPage[] = [...scan.pages.entries()]
    .sort(([a], [b]) => (a === "index" ? -1 : b === "index" ? 1 : a.localeCompare(b)))
    .map(([slug, rel]) => ({
      slug: normalizePageSlug(slug),
      title: slug === "index" ? "Home" : slug.charAt(0).toUpperCase() + slug.slice(1),
      path: rel,
      status: "ready" as const,
    }));

  // For multi-page (prefix-based) scans we return phase=null — the client looks
  // at each page.path. For flat single-phase scans we surface the phase name.
  const isMultiPagePrefix = scan.phase === "multi_page" || MULTI_PAGE_PREFIXES.includes(scan.phase as never);

  const manifest: SiteManifest = {
    run_id: runId,
    phase: isMultiPagePrefix ? null : scan.phase,
    pages,
    artifact_type: pages.length > 1 ? "site" : "landing_page",
  };

  return manifest;
}

/**
 * The run id a manifest request names, or null when the path is not a manifest
 * request. Expected patterns:
 *   /api/artifacts/{runId}/manifest.json
 *   /artifacts/{runId}/manifest.json
 */
export function manifestRunIdFromPath(pathname: string): string | null {
  return pathname.match(/\/artifacts\/([^/]+)\/manifest\.json$/)?.[1] ?? null;
}

/** Serves the manifest; the caller has already authorized access to the run. */
export async function handleManifest(req: Request, pool?: PgPool): Promise<Response> {
  const runId = manifestRunIdFromPath(new URL(req.url).pathname);
  if (!runId) {
    return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const manifest = await buildSiteManifest(runId, pool);
  if (!manifest) {
    return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  return new Response(JSON.stringify(manifest), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" },
  });
}
