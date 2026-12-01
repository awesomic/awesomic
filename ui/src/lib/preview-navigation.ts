import type { ArtifactPreview } from "@/api/artifact-discovery";

export interface PreviewNavigationEntry {
  path: string;
  label: string;
}

export interface PreviewNavigation {
  /** Whether the navigable set is a multi-page site or a slide deck. */
  kind: "page" | "slide";
  /** Workspace-relative root of the manifest-owned artifact bundle. */
  bundleRoot: string;
  /** All navigable entries in display order. */
  entries: PreviewNavigationEntry[];
  currentIndex: number;
  total: number;
  currentPath: string;
  currentLabel: string;
  previousPath: string | null;
  nextPath: string | null;
}

export const PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY = {
  ARTIFACT_DISCOVERY: "artifact-discovery",
  WORKSPACE_FALLBACK: "workspace-fallback",
} as const;
export type PreviewNavigationSlidePathAuthority =
  (typeof PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY)[keyof typeof PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY];

interface BuildPreviewNavigationOptions {
  /** Manifest-owned bundle selected by artifact resolution; pass `""` for the legacy root bundle. */
  authoritativeBundleRoot: string | undefined;
  /** Whether discovery or the live workspace file list owns slide membership. */
  slidePathAuthority: PreviewNavigationSlidePathAuthority;
  fallbackFilePaths?: readonly string[];
  orderedSlidePaths?: readonly string[];
}

/** A presentation bundle and its slides, regardless of how many there are. */
export interface PreviewSlideDeck {
  /** Workspace-relative root of the manifest-owned presentation bundle. */
  bundleRoot: string;
  /** Slides in display order — at least one. */
  entries: PreviewNavigationEntry[];
}

/**
 * Whether the preview is a presentation bundle at all, and which slides it
 * holds. Deliberately count-independent: a one-slide deck is still a deck, and
 * the slide artboard geometry must not hinge on whether there is a neighbour to
 * navigate to. `buildPreviewNavigation` layers the "is there something to switch
 * to" question on top of this.
 */
export function resolvePreviewSlideDeck(
  previews: ArtifactPreview[],
  selectedPath: string | null,
  {
    authoritativeBundleRoot,
    slidePathAuthority,
    fallbackFilePaths = [],
    orderedSlidePaths = [],
  }: BuildPreviewNavigationOptions,
): PreviewSlideDeck | null {
  const bundleRoot = resolveBundleRoot(previews, selectedPath, { authoritativeBundleRoot, slidePathAuthority });
  const entries = collectSlides(
    previews,
    slidePathAuthority === PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY.WORKSPACE_FALLBACK ? fallbackFilePaths : [],
    orderedSlidePaths,
    bundleRoot,
  );
  return entries.length > 0 ? { bundleRoot, entries } : null;
}

/**
 * Unified navigation across multi-page sites (`kind: "page"`) and slide decks
 * (`kind: "slide"`). Returns `null` when there is nothing to switch between
 * (single landing/banner, single-slide deck, or a non-navigable artifact) — ask
 * `resolvePreviewSlideDeck` instead when the question is "is this a deck". A
 * session is one or the other, so slides win when both are somehow present.
 */
export function buildPreviewNavigation(
  previews: ArtifactPreview[],
  selectedPath: string | null,
  options: BuildPreviewNavigationOptions,
): PreviewNavigation | null {
  const deck = resolvePreviewSlideDeck(previews, selectedPath, options);
  if (deck && deck.entries.length > 1) {
    return buildNavigation("slide", deck.bundleRoot, deck.entries, selectedPath);
  }

  const bundleRoot = deck?.bundleRoot ?? resolveBundleRoot(previews, selectedPath, options);
  const pages = collectPages(previews, bundleRoot);
  if (pages.length > 1) return buildNavigation("page", bundleRoot, pages, selectedPath);

  return null;
}

function resolveBundleRoot(
  previews: ArtifactPreview[],
  selectedPath: string | null,
  {
    authoritativeBundleRoot,
    slidePathAuthority,
  }: Pick<BuildPreviewNavigationOptions, "authoritativeBundleRoot" | "slidePathAuthority">,
): string {
  const selectedFallbackBundleRoot =
    slidePathAuthority === PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY.WORKSPACE_FALLBACK && selectedPath
      ? presentationBundleRootFromSlidePath(selectedPath)
      : null;
  return selectedFallbackBundleRoot ?? authoritativeBundleRoot ?? activeBundleRoot(previews, selectedPath);
}

function buildNavigation(
  kind: "page" | "slide",
  bundleRoot: string,
  entries: PreviewNavigationEntry[],
  selectedPath: string | null,
): PreviewNavigation {
  const selectedIndex = entries.findIndex((entry) => entry.path === selectedPath);
  const currentIndex = selectedIndex >= 0 ? selectedIndex : 0;
  const current = entries[currentIndex];
  if (!current) {
    // Unreachable — callers only invoke with entries.length > 1 — but keeps the
    // return type non-null without a non-null assertion.
    return {
      kind,
      bundleRoot,
      entries,
      currentIndex: 0,
      total: entries.length,
      currentPath: entries[0]?.path ?? "",
      currentLabel: entries[0]?.label ?? "",
      previousPath: null,
      nextPath: null,
    };
  }

  return {
    kind,
    bundleRoot,
    entries,
    currentIndex,
    total: entries.length,
    currentPath: current.path,
    currentLabel: current.label,
    previousPath: currentIndex > 0 ? (entries[currentIndex - 1]?.path ?? null) : null,
    nextPath: currentIndex < entries.length - 1 ? (entries[currentIndex + 1]?.path ?? null) : null,
  };
}

function collectSlides(
  previews: ArtifactPreview[],
  fallbackFilePaths: readonly string[],
  orderedSlidePaths: readonly string[],
  bundleRoot: string,
): PreviewNavigationEntry[] {
  const slidesByPath = new Map<string, ArtifactPreview>();
  for (const preview of previews) {
    if (preview.kind === "slide" && artifactBundleRoot(preview) === bundleRoot) {
      slidesByPath.set(preview.path, preview);
    }
  }
  const fallbackSlides: ArtifactPreview[] = [];
  for (const path of fallbackFilePaths) {
    if (
      !slidesByPath.has(path) &&
      isPresentationSlidePath(path) &&
      presentationBundleRootFromSlidePath(path) === bundleRoot
    ) {
      fallbackSlides.push({ path, bundleRoot, kind: "slide", slideIndex: slideIndexFromPath(path) });
    }
  }

  const discovered = [...slidesByPath.values(), ...fallbackSlides].sort(compareSlides);
  const discoveredByPath = new Map(discovered.map((preview) => [preview.path, preview]));
  const ordered = orderedSlidePaths
    .filter((path) => presentationBundleRootFromSlidePath(path) === bundleRoot)
    .map((path) => discoveredByPath.get(path))
    .filter((preview): preview is ArtifactPreview => preview !== undefined);
  const placed = new Set(ordered.map((preview) => preview.path));
  ordered.push(...discovered.filter((preview) => !placed.has(preview.path)));

  return ordered.map((preview, index) => ({
    path: preview.path,
    label: formatSlideLabel(index + 1),
  }));
}

function collectPages(previews: ArtifactPreview[], bundleRoot: string): PreviewNavigationEntry[] {
  const seen = new Set<string>();
  const entries: PreviewNavigationEntry[] = [];
  for (const preview of previews) {
    if (preview.kind !== "page" || artifactBundleRoot(preview) !== bundleRoot || seen.has(preview.path)) continue;
    seen.add(preview.path);
    entries.push({ path: preview.path, label: pageLabel(preview) });
  }
  return entries;
}

function pageLabel(preview: ArtifactPreview): string {
  return preview.label?.trim() || preview.pageSlug?.trim() || preview.path;
}

export function formatSlideLabel(slideNumber: number): string {
  return `Slide ${String(slideNumber).padStart(2, "0")}`;
}

export function isPresentationSlidePath(path: string): boolean {
  return presentationBundleRootFromSlidePath(path) !== null;
}

export function slideIndexFromPath(path: string): number | undefined {
  const match = /(?:^|\/)slides\/slide-(\d+)\/index\.html$/i.exec(path);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function slidePathFromIndex(slideIndex: number, bundleRoot = ""): string | null {
  if (!Number.isInteger(slideIndex) || slideIndex < 1) return null;
  const prefix = bundleRoot ? `${bundleRoot}/` : "";
  return `${prefix}slides/slide-${String(slideIndex).padStart(2, "0")}/index.html`;
}

export function presentationBundleRootFromSlidePath(path: string): string | null {
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return null;
  }
  const match = /^(?:(.+)\/)?slides\/slide-\d+\/index\.html$/i.exec(path);
  return match ? (match[1] ?? "") : null;
}

function compareSlides(a: ArtifactPreview, b: ArtifactPreview): number {
  const aIndex = a.slideIndex ?? Number.MAX_SAFE_INTEGER;
  const bIndex = b.slideIndex ?? Number.MAX_SAFE_INTEGER;
  if (aIndex !== bIndex) return aIndex - bIndex;
  return a.path.localeCompare(b.path);
}

function artifactBundleRoot(preview: ArtifactPreview): string {
  return preview.bundleRoot ?? "";
}

function activeBundleRoot(previews: readonly ArtifactPreview[], selectedPath: string | null): string {
  const selected = selectedPath ? previews.find((preview) => preview.path === selectedPath) : undefined;
  if (selected) return artifactBundleRoot(selected);
  if (selectedPath) {
    const slideBundleRoot = presentationBundleRootFromSlidePath(selectedPath);
    if (slideBundleRoot !== null) return slideBundleRoot;
  }
  return previews.find((preview) => preview.kind === "slide")?.bundleRoot ?? previews[0]?.bundleRoot ?? "";
}
