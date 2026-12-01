/**
 * sessionStorage persistence for `preview-store`'s manifest cache.
 *
 * Extracted from `preview-store.ts` so the store stays focused on reactive
 * state. This module owns:
 *   - the sessionStorage read/write shape + version + stale-TTL eviction
 *   - `areManifestsEquivalent` deep-equality (so `setManifest` can skip
 *     writes that don't change anything meaningful)
 *
 * The store calls into this module; nothing else should.
 */

import type { SiteManifest } from "@/lib/artifact-manifest-types";
import { STORAGE_KEYS } from "../lib/storage-keys";

/**
 * Persisted manifest entries older than this are dropped on hydrate. A live
 * generation may write slides for >10 min (20-slide deck + revisions), but
 * stale URLs from a run that finished hours ago would resurrect dead iframes.
 */
export const MANIFEST_STALE_MS = 10 * 60 * 1000;

const PERSIST_VERSION = 1;

export interface PersistedManifestState {
  manifestByRun: Record<string, SiteManifest | null>;
  manifestFetchedAt: Record<string, number>;
  selectedPageByRun: Record<string, string | null>;
}

const EMPTY: PersistedManifestState = { manifestByRun: {}, manifestFetchedAt: {}, selectedPageByRun: {} };

type PersistedShape = Partial<PersistedManifestState>;
type EnvelopeOrBare = ({ version?: number; state?: PersistedShape } & PersistedShape) | null;

function areManifestListsEqual<
  T extends
    | { path: string; title: string; status: string }
    | { path: string; title: string; status: string; index: number },
>(a: T[] | undefined, b: T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if ("index" in left || "index" in right) {
      if ((left as { index?: number }).index !== (right as { index?: number }).index) return false;
    }
    if (left.path !== right.path || left.title !== right.title || left.status !== right.status) return false;
    if ("slug" in left || "slug" in right) {
      if ((left as { slug?: string }).slug !== (right as { slug?: string }).slug) return false;
    }
  }
  return true;
}

/**
 * Deep-equal enough to skip a `setManifest` no-op. Compares the fields the UI
 * actually renders from; ignores field order / extraneous keys.
 */
export function areManifestsEquivalent(
  a: SiteManifest | null | undefined,
  b: SiteManifest | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return a === b;
  return (
    a.runId === b.runId &&
    a.phase === b.phase &&
    a.artifactType === b.artifactType &&
    a.aspectRatio === b.aspectRatio &&
    a.expectedSlideCount === b.expectedSlideCount &&
    // presentationFormat MUST be in this comparison: a stale cached manifest
    // without this field (legacy session, pre-fix) compared against a fresh
    // one with `presentationFormat: "pptx"` would otherwise be deemed
    // equivalent → setManifest no-ops → canvas renders the iframe path on a
    // native-PPTX run and shows raw slide.json. See manifest-persistence test.
    a.presentationFormat === b.presentationFormat &&
    areManifestListsEqual(a.pages, b.pages) &&
    areManifestListsEqual(a.slides, b.slides)
  );
}

export function readPersistedManifestState(): PersistedManifestState {
  try {
    if (typeof sessionStorage === "undefined") return EMPTY;
    const raw = sessionStorage.getItem(STORAGE_KEYS.previewManifests);
    if (!raw) return EMPTY;

    const parsed = JSON.parse(raw) as EnvelopeOrBare;
    const persisted: PersistedShape | undefined =
      parsed && typeof parsed === "object" && "state" in parsed && parsed.state ? parsed.state : (parsed ?? undefined);

    const now = Date.now();
    const fresh: Record<string, SiteManifest | null> = {};
    const freshAt: Record<string, number> = {};
    const freshSelectedPageByRun: Record<string, string | null> = {};
    const at = persisted?.manifestFetchedAt ?? {};
    const by = persisted?.manifestByRun ?? {};
    const selectedPageByRun = persisted?.selectedPageByRun ?? {};

    for (const [runId, ts] of Object.entries(at)) {
      if (typeof ts === "number" && now - ts < MANIFEST_STALE_MS) {
        fresh[runId] = by[runId] ?? null;
        freshAt[runId] = ts;
        if (Object.hasOwn(selectedPageByRun, runId)) {
          const selectedSlug = selectedPageByRun[runId];
          if (typeof selectedSlug === "string" || selectedSlug === null) {
            freshSelectedPageByRun[runId] = selectedSlug;
          }
        }
      }
    }

    return { manifestByRun: fresh, manifestFetchedAt: freshAt, selectedPageByRun: freshSelectedPageByRun };
  } catch {
    return EMPTY;
  }
}

export function writePersistedManifestState(state: PersistedManifestState): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(
      STORAGE_KEYS.previewManifests,
      JSON.stringify({
        state,
        version: PERSIST_VERSION,
      }),
    );
  } catch {
    // Best-effort only — preview cache should never block the UI.
  }
}
