import type {
  ArtifactDiscoveryResponse,
  ArtifactDownload,
  ArtifactItem,
  ArtifactPreview,
} from "../api/artifact-discovery";
import { previewTypeForPath } from "./preview-type";

interface FileState {
  path: string;
  deletedAt?: string | null;
}

/** A file this chat's agent wrote or changed, ordered by the stream `seq` of its last write. */
interface ChatWrite {
  path: string;
  deletedAt: string | null;
  seq: number;
}

interface ResolveAgentArtifactSelectionInput {
  discovery: ArtifactDiscoveryResponse;
  selectedPath: string | null;
  files?: ReadonlyMap<string, FileState> | readonly FileState[];
  /**
   * The user explicitly chose this path from a trusted in-app file affordance.
   * Session workspaces can contain seeded project files that are readable from
   * the files endpoint but absent from artifact discovery and file_write SSE.
   */
  allowUnlistedSelectedPath?: boolean;
  /**
   * The files this chat's agent wrote or changed. Every chat in a project shares its files, so
   * discovery's project-wide preferred file can be a page an earlier chat made; without a choice
   * the preview opens the page this chat made instead.
   */
  chatWrites?: ReadonlyMap<string, ChatWrite> | null;
}

export interface ResolvedAgentArtifactSelection {
  currentItem: ArtifactItem | null;
  activeBundleRoot: string;
  downloads: ArtifactDownload[];
  preferredPreviewPath: string | null;
  previewPath: string | null;
  routePath: string | null;
  selectedWasStale: boolean;
}

export function resolveAgentArtifactSelection({
  discovery,
  selectedPath,
  files,
  allowUnlistedSelectedPath = false,
  chatWrites,
}: ResolveAgentArtifactSelectionInput): ResolvedAgentArtifactSelection {
  const fileByPath = normalizeFileMap(files);
  const livePreviews = discovery.previews.filter((preview) => isPathLive(preview.path, fileByPath));
  const previewByPath = new Map(livePreviews.map((preview) => [preview.path, preview]));
  const liveItems = discovery.items.filter((item) => isPathLive(item.path, fileByPath));
  const itemByPath = new Map(liveItems.map((item) => [item.path, item]));
  const explicitPath = normalizePath(selectedPath);
  const explicitIsValid =
    explicitPath !== null &&
    previewTypeForPath(explicitPath) !== "none" &&
    isPathLive(explicitPath, fileByPath) &&
    (allowUnlistedSelectedPath ||
      previewByPath.has(explicitPath) ||
      itemByPath.has(explicitPath) ||
      fileByPath.has(explicitPath));
  const chatPreviewPath = explicitIsValid ? null : latestChatPreviewPath(chatWrites, previewByPath);
  const activeBundleRoot = resolveActiveBundleRoot(discovery, explicitIsValid ? explicitPath : chatPreviewPath);
  const bundlePreviews = livePreviews.filter((preview) => bundleRootOf(preview) === activeBundleRoot);
  const bundleItems = liveItems.filter((item) => bundleRootOf(item) === activeBundleRoot);
  const downloads = discovery.downloads.filter(
    (download) => bundleRootOf(download) === activeBundleRoot && isPathLive(download.path, fileByPath),
  );
  const preferredItem = resolvePreferredItem(
    discovery,
    activeBundleRoot,
    bundleItems,
    previewByPath,
    itemByPath,
    fileByPath,
  );
  const preferredPreviewPath = resolvePreferredPreviewPath(preferredItem, bundlePreviews);
  // The bundle's own entry still opens when this chat wrote or changed it (a site or deck this chat
  // made opens on its first page, not its last); otherwise the page this chat touched last.
  const chatWroteEntry = preferredPreviewPath !== null && chatWrites?.get(preferredPreviewPath)?.deletedAt === null;
  const defaultPath = chatPreviewPath && !chatWroteEntry ? chatPreviewPath : preferredPreviewPath;
  const previewPath = explicitIsValid ? explicitPath : defaultPath;

  return {
    currentItem: preferredItem,
    activeBundleRoot,
    downloads,
    preferredPreviewPath,
    previewPath,
    routePath: previewPath,
    selectedWasStale: explicitPath !== null && !explicitIsValid,
  };
}

/** The previewable page this chat wrote or changed last that discovery still lists, or null. */
function latestChatPreviewPath(
  chatWrites: ReadonlyMap<string, ChatWrite> | null | undefined,
  previewByPath: ReadonlyMap<string, ArtifactPreview>,
): string | null {
  let latest: ChatWrite | null = null;
  for (const write of chatWrites?.values() ?? []) {
    if (write.deletedAt !== null || !previewByPath.has(write.path)) continue;
    if (latest === null || write.seq > latest.seq) latest = write;
  }
  return latest?.path ?? null;
}

function resolvePreferredPreviewPath(
  preferredItem: ArtifactItem | null,
  livePreviews: readonly ArtifactPreview[],
): string | null {
  if (preferredItem?.type === "preview") return preferredItem.path;
  if (preferredItem?.type === "download") return livePreviews[0]?.path ?? null;
  return null;
}

function resolvePreferredItem(
  discovery: ArtifactDiscoveryResponse,
  activeBundleRoot: string,
  bundleItems: readonly ArtifactItem[],
  previewByPath: ReadonlyMap<string, ArtifactPreview>,
  itemByPath: ReadonlyMap<string, ArtifactItem>,
  fileByPath: ReadonlyMap<string, FileState>,
): ArtifactItem | null {
  if (discovery.preferredItem && bundleRootOf(discovery.preferredItem) === activeBundleRoot) {
    return isPathLive(discovery.preferredItem.path, fileByPath) ? discovery.preferredItem : null;
  }

  if (discovery.manifestPreferredPath) {
    if (bundleRootOfPath(discovery.manifestPreferredPath, discovery) === activeBundleRoot) return null;
    const bundleDownload = bundleItems.find((item) => item.type === "download");
    if (bundleDownload) return bundleDownload;
    const bundlePreview = bundleItems.find((item) => item.type === "preview");
    return bundlePreview ?? null;
  }

  const preferredPreviewPath = normalizePath(discovery.preferredPath);
  if (
    !preferredPreviewPath ||
    !isPathLive(preferredPreviewPath, fileByPath) ||
    bundleRootOfPath(preferredPreviewPath, discovery) !== activeBundleRoot
  ) {
    return bundleItems[0] ?? null;
  }

  const existingItem = itemByPath.get(preferredPreviewPath);
  if (existingItem?.type === "preview") return existingItem;

  const preview = previewByPath.get(preferredPreviewPath);
  if (!preview) return null;

  return {
    type: "preview",
    path: preview.path,
    bundleRoot: bundleRootOf(preview),
    label: preview.label,
    mimeType: "text/html",
    size: 0,
    source: preview.source,
    previewKind: preview.kind,
    pageSlug: preview.pageSlug,
    slideIndex: preview.slideIndex,
    group: preview.group,
  };
}

function resolveActiveBundleRoot(discovery: ArtifactDiscoveryResponse, selectedPath: string | null): string {
  if (selectedPath) return bundleRootOfPath(selectedPath, discovery);
  if (discovery.preferredItem) return bundleRootOf(discovery.preferredItem);
  const preferredPath = normalizePath(discovery.preferredPath ?? discovery.preferredDownloadPath);
  if (preferredPath) return bundleRootOfPath(preferredPath, discovery);
  return bundleRootOf(discovery.previews[0] ?? discovery.downloads[0] ?? discovery.items[0]);
}

function bundleRootOf(value: { bundleRoot?: string | undefined } | undefined): string {
  return value?.bundleRoot ?? "";
}

function bundleRootOfPath(path: string, discovery: ArtifactDiscoveryResponse): string {
  const exact =
    discovery.previews.find((preview) => preview.path === path) ??
    discovery.downloads.find((download) => download.path === path) ??
    discovery.items.find((item) => item.path === path);
  if (exact) return bundleRootOf(exact);

  let owner = "";
  for (const candidate of [...discovery.previews, ...discovery.downloads, ...discovery.items]) {
    const bundleRoot = bundleRootOf(candidate);
    if (bundleRoot && path.startsWith(`${bundleRoot}/`) && bundleRoot.length > owner.length) owner = bundleRoot;
  }
  return owner;
}

function normalizeFileMap(files: ResolveAgentArtifactSelectionInput["files"]): ReadonlyMap<string, FileState> {
  if (!files) return new Map();
  if (isFileStateArray(files)) return new Map(files.map((file) => [file.path, file]));
  return files;
}

function isFileStateArray(
  files: NonNullable<ResolveAgentArtifactSelectionInput["files"]>,
): files is readonly FileState[] {
  return Array.isArray(files);
}

function isPathLive(path: string, fileByPath: ReadonlyMap<string, FileState>): boolean {
  return fileByPath.get(path)?.deletedAt == null;
}

function normalizePath(path: string | null): string | null {
  const trimmed = path?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The session to verify a preview link's file against before the preview may
 * replace it, or null when no check is needed. A link that names its session
 * always checks there. A link without one — the address bar's own
 * `?view=preview&file=…` — checks the current chat only while that file is a
 * stale selection the chat does not list (a cold deep link, a file another chat
 * wrote): without the check the preview falls back to the preferred file and
 * rewrites the address. A file this chat deleted is not checked; it falls back.
 */
export function previewRouteProbeSessionId(input: {
  routeFilePath: string | null;
  explicitSessionId: string | null;
  sessionId: string | null;
  routeFileIsStaleSelection: boolean;
  routeFileWasDeleted: boolean;
}): string | null {
  if (!input.routeFilePath) return null;
  if (input.explicitSessionId) return input.explicitSessionId;
  if (!input.routeFileIsStaleSelection || input.routeFileWasDeleted) return null;
  return input.sessionId;
}
