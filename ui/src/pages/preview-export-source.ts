import type { PreviewNavigation } from "@/lib/preview-navigation";
import { type PreviewType, previewTypeForPath } from "@/lib/preview-type";

/** A file the preview's Download control offers. */
export interface PreviewDownload {
  path: string;
  label?: string | undefined;
}

// A page needs its sibling assets, so its download is whatever the bundle declares (a ZIP, a deck).
const SELF_CONTAINED_PREVIEW_TYPES: ReadonlySet<PreviewType> = new Set([
  "image",
  "video",
  "pdf",
  "markdown",
  "json",
  "code",
]);

/**
 * What Download offers: the file on screen first, then the rest of the bundle's declared downloads.
 * A past version is not offered as the file on screen — the download route serves the latest bytes.
 */
export function buildPreviewDownloads(input: {
  shownPath: string | null;
  viewingHistory: boolean;
  downloads: readonly PreviewDownload[];
}): PreviewDownload[] {
  const { shownPath, viewingHistory, downloads } = input;
  if (!shownPath || viewingHistory || !SELF_CONTAINED_PREVIEW_TYPES.has(previewTypeForPath(shownPath))) {
    return [...downloads];
  }
  const declared = downloads.find((download) => download.path === shownPath);
  return [declared ?? { path: shownPath }, ...downloads.filter((download) => download.path !== shownPath)];
}

export function buildPresentationExportSourceKey(
  sessionId: string | null,
  navigation: PreviewNavigation | null,
  latestFileWriteSeq: number,
  runSettledSeq: number,
): string {
  if (!sessionId || navigation?.kind !== "slide") return "";
  return [
    sessionId,
    navigation.bundleRoot,
    ...navigation.entries.map((entry) => entry.path),
    latestFileWriteSeq,
    runSettledSeq,
  ].join("\n");
}
