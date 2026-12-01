/**
 * Adapts a legacy completed-run artifact directory (`<artifactsDir>/<runId>/<phase>/...`)
 * to `GalleryPreflightSource`, for Feature 3's migration pass — the run-artifact
 * counterpart to `session-source.ts`. Legacy run artifacts are plain, already
 * worker-generated files on local disk, so this reuses the same
 * path-traversal-safe resolver (`resolveArtifactPath`) the live artifact
 * static route already uses rather than re-deriving path safety rules.
 */

import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveArtifactPath } from "../api/routes/artifact-static.ts";
import { isPublicIndexAssetPath } from "../shared/public-page-assets.ts";
import type { GalleryPreflightSource } from "./preflight.ts";

/**
 * Probe order for "what does this run currently resolve to" — mirrors the
 * UI's legacy phase-probing loop (`ui/src/lib/phases.ts` DEFAULT_FALLBACK_PHASE,
 * then "design", then "revision_edit") so the migration freezes the exact
 * same content a viewer would currently see.
 */
export const GALLERY_MIGRATION_PHASE_PROBE_ORDER = ["ui_design", "design", "revision_edit"] as const;

/**
 * The first phase (in probe order) whose `index.html` exists for this run,
 * or null if none do.
 */
export async function resolveGalleryMigrationPhase(artifactsDir: string, runId: string): Promise<string | null> {
  for (const phase of GALLERY_MIGRATION_PHASE_PROBE_ORDER) {
    const indexPath = resolveArtifactPath(artifactsDir, `${runId}/${phase}/index.html`);
    if (!indexPath) continue;
    if (await Bun.file(indexPath).exists()) return phase;
  }
  return null;
}

function resolveWithin(artifactsDir: string, runId: string, phase: string, relativePath: string): string | null {
  return resolveArtifactPath(artifactsDir, `${runId}/${phase}/${relativePath}`);
}

async function resolveRegularFileWithinPhase(
  artifactsDir: string,
  runId: string,
  phase: string,
  relativePath: string,
): Promise<string | null> {
  // A run folder is private to its owner, so read only what a share link of
  // its page would make public — the page and its styles, media and scripts —
  // and a Trends copy of an older showcase carries nothing a live one could not.
  if (relativePath !== "index.html" && !isPublicIndexAssetPath(relativePath)) return null;
  const absolutePath = resolveWithin(artifactsDir, runId, phase, relativePath);
  const phaseRoot = resolveWithin(artifactsDir, runId, phase, "");
  if (!absolutePath || !phaseRoot) return null;
  try {
    const [entry, realPhaseRoot, realAbsolutePath] = await Promise.all([
      lstat(absolutePath),
      realpath(phaseRoot),
      realpath(absolutePath),
    ]);
    if (!entry.isFile()) return null;
    // Comparing against the path resolved beneath the canonical phase root
    // rejects both a final symlink and any symlinked directory component.
    if (realAbsolutePath !== resolve(realPhaseRoot, relativePath)) return null;
    return realAbsolutePath;
  } catch {
    return null;
  }
}

export function createRunGalleryPreflightSource(
  artifactsDir: string,
  runId: string,
  phase: string,
): GalleryPreflightSource {
  return {
    async readText(relativePath) {
      const abs = await resolveRegularFileWithinPhase(artifactsDir, runId, phase, relativePath);
      if (!abs) return null;
      return Bun.file(abs).text();
    },
    async exists(relativePath) {
      return (await resolveRegularFileWithinPhase(artifactsDir, runId, phase, relativePath)) !== null;
    },
    async readBytes(relativePath) {
      const abs = await resolveRegularFileWithinPhase(artifactsDir, runId, phase, relativePath);
      if (!abs) return null;
      return new Uint8Array(await Bun.file(abs).arrayBuffer());
    },
  };
}
