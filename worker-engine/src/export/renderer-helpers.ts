/**
 * Shared helpers for renderers that drive Chromium against the worker's own
 * /artifacts/ origin (pdf, pptx-screens, pptx-editable). Extracted to one place
 * so timeout / origin / base-href / phase-segment behaviour can't drift across
 * renderers — see AGENTS.md § Git, review, and completion 🧱 / §14.
 */

import { relative } from "node:path";

/** Whole-job ceiling — keeps an export under the 90s HTTP timeout w/ headroom. */
export const TOTAL_JOB_TIMEOUT_MS = 80_000;
export const PER_PAGE_TIMEOUT_MS = 45_000;
/**
 * Production wait after page.goto() for late layout / web-font / image
 * settle before screenshot.
 */
const PRODUCTION_PER_PAGE_SETTLE_MS = 200;

/**
 * Resolve the effective per-page settle window. Returns the production
 * value (200 ms) unless `NODE_ENV === "test"` AND `RENDERER_SETTLE_MS` is
 * set to a finite non-negative integer. Tests with mocked Playwright skip
 * the real browser entirely, so the wait is dead time — `bun test` sets
 * `NODE_ENV=test` automatically and `RENDERER_SETTLE_MS=10` shaves
 * ~600 ms per pptx/pdf renderer test file. A leaked override in
 * production env is ignored.
 */
export function resolveRendererSettleMs(env: NodeJS.ProcessEnv): number {
  if (env.NODE_ENV !== "test") return PRODUCTION_PER_PAGE_SETTLE_MS;
  const raw = env.RENDERER_SETTLE_MS;
  if (raw === undefined || raw === "") return PRODUCTION_PER_PAGE_SETTLE_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`RENDERER_SETTLE_MS=${raw} invalid (expected non-negative integer); refusing silent fallback.`);
  }
  return parsed;
}

export const PER_PAGE_SETTLE_MS = resolveRendererSettleMs(process.env);

/**
 * Internal origin that names the worker's `/artifacts/` URL space. A render
 * never fetches it: its confined context answers every URL under the run's
 * prefix from disk (`createArtifactDiskServer`), so the route needs no auth
 * exemption for the worker.
 */
export function getInternalServerOrigin(): string {
  const port = process.env.PORT || "3000";
  return `http://127.0.0.1:${port}`;
}

/**
 * The run's own `/artifacts/{runId}/` route on the internal origin: the only
 * internal prefix an export's confined browser context may load.
 */
export function runArtifactsPrefix(runId: string): string {
  return `${getInternalServerOrigin()}/artifacts/${runId}/`;
}

/**
 * Phase dir as a forward-slash-separated relative path under the run dir.
 * Win32 paths (`runDir\\phase`) are normalised to `phase` for URL use.
 */
export function phaseSegment(runDir: string, phaseDir: string): string {
  return relative(runDir, phaseDir).split("\\").join("/");
}

/**
 * Inject `<base href>` so relative asset URLs in the rendered HTML resolve
 * via the supplied origin (typically the worker's public /artifacts/ route).
 */
export function injectBase(html: string, baseHref: string): string {
  const tag = `<base href="${baseHref}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${tag}`);
  }
  return `${tag}${html}`;
}
