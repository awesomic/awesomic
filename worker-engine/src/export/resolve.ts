/**
 * Resolve the artifact root for a run and pick the canonical entry HTML.
 *
 * Feature 05 (committed HTML / tweaks) is a soft dependency: if the run has
 * `index_committed.html` we prefer it (committed tweaks applied), else fall
 * back to `index.html`. Multi-page runs have multiple page directories — the
 * caller is expected to pass the entry phase explicitly when needed.
 *
 * Layout reference (matches `routes/artifact-editor.ts`):
 *   artifacts/{runId}/{phase}/index.html               — single-page or per-page
 *   artifacts/{runId}/{phase}/index_committed.html     — F05 committed snapshot
 *   artifacts/{runId}/exports/                         — our cache (excluded
 *                                                        by hashArtifactDir)
 */

import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/index.ts";

const ARTIFACTS_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

export const ARTIFACT_ENTRY_FILES = {
  committed: "index_committed.html",
  original: "index.html",
} as const;

export interface ArtifactRoot {
  /** Absolute path to artifacts/{runId}/. */
  runDir: string;
  /** Absolute path to artifacts/{runId}/exports/ — created lazily by renderers. */
  exportsDir: string;
}

export interface ArtifactEntry {
  /** Absolute path to the HTML file the renderer should consume. */
  htmlPath: string;
  /** True iff F05 committed-HTML override was used. */
  isCommitted: boolean;
  /** Phase name the entry was resolved under (e.g. "ui_design", "ui_design_p_pricing"). */
  phase: string;
}

/** Returns the resolved artifact root for a run. The `exports/` dir is not auto-created. */
export async function resolveArtifactRoot(runId: string): Promise<ArtifactRoot | null> {
  const runDir = join(ARTIFACTS_ROOT, runId);
  try {
    const s = await stat(runDir);
    if (!s.isDirectory()) return null;
  } catch {
    return null;
  }
  return {
    runDir,
    exportsDir: join(runDir, "exports"),
  };
}

/**
 * Pick the canonical entry HTML for a phase. Prefers F05 committed, falls
 * back to original. Returns null if neither exists (artifact wasn't produced).
 */
export function resolveEntryHtml(runDir: string, phase: string): ArtifactEntry | null {
  const phaseDir = join(runDir, phase);
  const committed = join(phaseDir, ARTIFACT_ENTRY_FILES.committed);
  if (existsSync(committed)) {
    return { htmlPath: committed, isCommitted: true, phase };
  }
  const original = join(phaseDir, ARTIFACT_ENTRY_FILES.original);
  if (existsSync(original)) {
    return { htmlPath: original, isCommitted: false, phase };
  }
  return null;
}
