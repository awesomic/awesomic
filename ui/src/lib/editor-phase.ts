import type { SiteManifest } from "./artifact-manifest-types";

export type EditorReadOnlyReason = "inherited_page" | "missing_page" | null;

export interface EditorPhaseResult {
  phase: string;
  readOnlyReason: EditorReadOnlyReason;
}

/**
 * Derive which phase directory the code editor should load for a given canvas selection.
 *
 * Contract (see AGENTS.md § Conditional gotchas):
 *   - Manifest path shape A (`{phase_dir}/index.html`) → extract phase from first segment.
 *   - Manifest path shape C (`/api/artifacts/...` absolute URL) → inherited from parent run,
 *     editor cannot write; return fallback phase + readOnlyReason="inherited_page".
 *   - `page.status === "missing"` → phase from path, readOnlyReason="missing_page" (skeleton).
 *   - No manifest / no slug / unmatched slug (canvas still syncing) → fallback, no read-only.
 *
 * Known gap: flat legacy layouts (`ui_design/{slug}.html`, shape B) are NOT produced by the
 * current pipeline, but if they ever are, this helper returns `ui_design` as the phase and
 * the backend editor endpoint hardcodes `index.html` — it would silently load the wrong file.
 * Fix would need a `?file=` query param + backend changes (out of scope here).
 */
export function deriveEditorPhase(
  manifest: SiteManifest | null | undefined,
  selectedSlug: string | null | undefined,
  fallbackPhase: string,
): EditorPhaseResult {
  if (!manifest?.pages || manifest.pages.length === 0) {
    return { phase: fallbackPhase, readOnlyReason: null };
  }

  if (!selectedSlug) {
    return { phase: fallbackPhase, readOnlyReason: null };
  }

  const page = manifest.pages.find((p) => p.slug === selectedSlug);
  if (!page) {
    // Unmatched slug = canvas/manifest still syncing (race at load). Treat as
    // "no selection" so the editor shows the fallback without a read-only flag.
    return { phase: fallbackPhase, readOnlyReason: null };
  }

  if (page.path.startsWith("/")) {
    return { phase: fallbackPhase, readOnlyReason: "inherited_page" };
  }

  const firstSegment = page.path.split("/")[0];
  const derivedPhase = firstSegment ? firstSegment : fallbackPhase;

  if (page.status === "missing") {
    // Page is registered in the manifest but not yet written — show the skeleton
    // under the correct phase, without firing a fetch against a not-yet-written URL.
    return { phase: derivedPhase, readOnlyReason: "missing_page" };
  }

  return { phase: derivedPhase, readOnlyReason: null };
}
