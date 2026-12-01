import { closeSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { openInitializedChatContextFd } from "./chat-context.ts";
import { DIRECTORY_OPEN_FLAGS, readFileAtBoundedResult } from "./directory-fd.ts";
import { mimeFromPath } from "./mime-detect.ts";
import { type ListWorkspaceFilesOptions, listWorkspaceFiles, type WorkspaceFile } from "./workspace.ts";
import {
  ARTIFACT_MANIFEST_FILE,
  WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
  WORKSPACE_SEED_MANIFEST_FILE,
} from "./workspace-platform-files.ts";

export const ARTIFACT_BUNDLE_ROOT_FIELD = "bundleRoot" as const;
export const MAX_ARTIFACT_BUNDLE_DEPTH = 6;
const EXCLUDED_ARTIFACT_BUNDLE_DIRS = new Set(["node_modules"]);

export type ArtifactPreviewKind = "single" | "page" | "slide" | "html";
export type ArtifactItemType = "preview" | "download";

export interface ArtifactPreview {
  path: string;
  [ARTIFACT_BUNDLE_ROOT_FIELD]: string;
  kind: ArtifactPreviewKind;
  label?: string;
  group?: string;
  pageSlug?: string;
  slideIndex?: number;
  source?: "v2" | "legacy_import";
}

export interface ArtifactDownload {
  path: string;
  [ARTIFACT_BUNDLE_ROOT_FIELD]: string;
  label?: string;
  mimeType: string;
  size: number;
  source?: "v2" | "legacy_import";
  downloadUrl?: string;
}

export interface ArtifactItem {
  type: ArtifactItemType;
  path: string;
  [ARTIFACT_BUNDLE_ROOT_FIELD]: string;
  label?: string;
  mimeType: string;
  size: number;
  source?: "v2" | "legacy_import";
  previewKind?: ArtifactPreviewKind;
  pageSlug?: string;
  slideIndex?: number;
  group?: string;
  downloadUrl?: string;
}

export interface ArtifactDiscoveryResult {
  previews: ArtifactPreview[];
  downloads: ArtifactDownload[];
  items: ArtifactItem[];
  preferredPath: string | null;
  preferredDownloadPath: string | null;
  preferredItem: ArtifactItem | null;
  manifestPreferredPath: string | null;
}

interface ArtifactJsonHint {
  path?: unknown;
  kind?: unknown;
  label?: unknown;
  group?: unknown;
  pageSlug?: unknown;
  slideIndex?: unknown;
  source?: unknown;
  mimeType?: unknown;
  type?: unknown;
}

export interface ArtifactDiscoveryHints {
  previews?: readonly ArtifactJsonHint[];
  downloads?: readonly ArtifactJsonHint[];
  items?: readonly ArtifactJsonHint[];
  preferredPath?: string | null;
}

interface ArtifactBundleManifest {
  bundleRoot: string;
  hints: ArtifactDiscoveryHints;
  /**
   * The current chat's own manifest. It is mounted at the root bundle, yet its
   * downloads may sit inside a nested bundle (a video generated under a deck's
   * bundle-local `output_dir`). Only this chat lists them, so they are kept and
   * reported under the bundle that owns the file instead of being dropped.
   */
  chatScoped?: true;
}

interface ArtifactBundleManifestDiscovery {
  manifests: ArtifactBundleManifest[];
  fallbackBundleRoots: string[];
  invalidManifests: InvalidArtifactManifest[];
}

/** One manifest the validator rejected, named by the rule that rejected it. */
export interface InvalidArtifactManifest {
  path: string;
  reason: ArtifactManifestRejection;
}

export interface ArtifactDiscoveryOptions {
  /** Flag-enabled current-chat metadata root. Absent preserves legacy root discovery. */
  chatContextRoot?: string | null;
  /** Optional scan bounds for non-interactive callers such as card preview backfill. */
  fileListOptions?: ListWorkspaceFilesOptions;
  /**
   * The project tree to discover in, when it is not the host folder at
   * `cwdPath` (a project on its Drive is read from Files). Chat-scoped
   * manifests still come from the chat context root.
   */
  tree?: ArtifactDiscoveryTree;
}

/** Where discovery lists files and reads manifests: the host folder, or Files for a Drive project. */
export interface ArtifactDiscoveryTree {
  list(): Promise<WorkspaceFile[]>;
  /** A file's UTF-8 text; throws when it cannot be read. */
  readText(path: string): Promise<string>;
}

function hostArtifactDiscoveryTree(cwdPath: string, options?: ListWorkspaceFilesOptions): ArtifactDiscoveryTree {
  return {
    list: () => listWorkspaceFiles(cwdPath, options),
    readText: (path) => readFile(join(cwdPath, path), "utf-8"),
  };
}

export async function discoverArtifacts(
  cwdPath: string,
  options: ArtifactDiscoveryOptions = {},
): Promise<ArtifactDiscoveryResult> {
  return (await discoverArtifactsWithContext(cwdPath, options)).result;
}

export interface ArtifactDiscoveryContext {
  result: ArtifactDiscoveryResult;
  /**
   * Preferred path declared by a valid current-chat manifest, never a legacy
   * fallback. Reported in the same normalized path space as
   * `result.manifestPreferredPath` so the two are directly comparable.
   */
  chatScopedManifestPreferredPath: string | null;
  manifestDeclaredSlidePathsByBundleRoot: ReadonlyMap<string, readonly string[]>;
  bundleRoots: readonly string[];
  /**
   * Bundle manifests this pass rejected, so the turn that produced them can
   * name the rule once. Chat-scoped manifests keep their own valid/invalid
   * shape and are not repeated here.
   */
  invalidManifests: readonly InvalidArtifactManifest[];
}

export async function discoverArtifactsWithContext(
  cwdPath: string,
  options: ArtifactDiscoveryOptions = {},
): Promise<ArtifactDiscoveryContext> {
  const tree = options.tree ?? hostArtifactDiscoveryTree(cwdPath, options.fileListOptions);
  const files = await tree.list();
  const scopedManifest = await readScopedArtifactManifest(cwdPath, options.chatContextRoot);
  // The scoped manifest is mounted at the root bundle below, so its preferred
  // path is published through the same resolver the discovery result uses.
  // Raw manifest text ("./images/logo.png") normalizes to "images/logo.png"
  // there, and an unnormalized copy here would never match it.
  const chatScopedManifestPreferredPath =
    scopedManifest.kind === "valid" ? resolveBundleArtifactPath("", scopedManifest.hints.preferredPath) : null;
  const legacyRootExcluded = scopedManifest.kind !== "absent";
  const discovered = await readArtifactBundleManifests(
    tree,
    legacyRootExcluded ? files.filter((file) => file.path !== ARTIFACT_MANIFEST_FILE) : files,
  );
  const manifests =
    scopedManifest.kind === "valid"
      ? [{ bundleRoot: "", hints: scopedManifest.hints, chatScoped: true as const }, ...discovered.manifests]
      : scopedManifest.kind === "invalid"
        ? [{ bundleRoot: "", hints: {} }, ...discovered.manifests]
        : discovered.manifests;
  const fallbackBundleRoots = discovered.fallbackBundleRoots;
  if (manifests.length > 0 || fallbackBundleRoots.length > 0) {
    const declaredBundleRoots = [...manifests.map((manifest) => manifest.bundleRoot), ...fallbackBundleRoots];
    const hasRootBundleBoundary = declaredBundleRoots.includes("");
    const legacyRootHints = hasRootBundleBoundary ? null : await readArtifactManifest(tree, "artifact.json");
    const hasPhysicalLegacyRootDeck =
      !hasRootBundleBoundary &&
      files.some(
        (file) =>
          file.size > 0 &&
          file.path.toLowerCase().endsWith(".html") &&
          bundleRootForPath(file.path, declaredBundleRoots) === "" &&
          isSlidePath(file.path, ""),
      );
    const activeManifests = legacyRootHints ? [...manifests, { bundleRoot: "", hints: legacyRootHints }] : manifests;
    const activeFallbackBundleRoots =
      legacyRootHints || hasPhysicalLegacyRootDeck ? [...fallbackBundleRoots, ""] : fallbackBundleRoots;

    return {
      result: discoverArtifactsFromFiles(files, {}, activeManifests, activeFallbackBundleRoots),
      chatScopedManifestPreferredPath,
      manifestDeclaredSlidePathsByBundleRoot: new Map(
        manifests.map((manifest) => [manifest.bundleRoot, declaredManifestSlidePaths(manifest)]),
      ),
      bundleRoots: [
        ...new Set([...activeManifests.map((manifest) => manifest.bundleRoot), ...activeFallbackBundleRoots]),
      ],
      invalidManifests: discovered.invalidManifests,
    };
  }
  const hints = await readLegacyArtifactJsonHints(tree);
  return {
    result: discoverArtifactsFromFiles(files, hints),
    chatScopedManifestPreferredPath,
    manifestDeclaredSlidePathsByBundleRoot: new Map(),
    bundleRoots: [],
    invalidManifests: discovered.invalidManifests,
  };
}

type ScopedArtifactManifest =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "valid"; hints: ArtifactDiscoveryHints };

async function readScopedArtifactManifest(
  cwdPath: string,
  chatContextRoot: string | null | undefined,
): Promise<ScopedArtifactManifest> {
  if (!chatContextRoot) return { kind: "absent" };
  let contextFd: number | null = null;
  try {
    contextFd = await openInitializedChatContextFd(cwdPath, chatContextRoot);
    const result = readFileAtBoundedResult(contextFd, ARTIFACT_MANIFEST_FILE, WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES);
    if (result.kind === "absent") return { kind: "absent" };
    if (result.kind === "untrusted") return { kind: "invalid" };
    const hints = parseArtifactManifest(result.data.toString("utf-8"));
    return hints ? { kind: "valid", hints } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  } finally {
    if (contextFd !== null) closeSync(contextFd);
  }
}

export function discoverArtifactsFromFiles(
  files: readonly WorkspaceFile[],
  hints: readonly ArtifactJsonHint[] | ArtifactDiscoveryHints = {},
  bundleManifests: readonly ArtifactBundleManifest[] = [],
  fallbackBundleRoots: readonly string[] = [],
): ArtifactDiscoveryResult {
  const manifest: ArtifactDiscoveryHints = Array.isArray(hints)
    ? { previews: hints }
    : (hints as ArtifactDiscoveryHints);
  const hasBundleBoundaries = bundleManifests.length > 0 || fallbackBundleRoots.length > 0;
  const manifests: readonly ArtifactBundleManifest[] = hasBundleBoundaries
    ? bundleManifests
    : [{ bundleRoot: "", hints: manifest }];
  const bundleRoots = [...bundleManifests.map((entry) => entry.bundleRoot), ...fallbackBundleRoots];
  // `legacy/runs/<runId>/...` is the full per-run archive the legacy backfill
  // mirrors for AI context (reference clones, research scrapes, intermediate
  // revisions). Those are not previewable artifacts — they exist purely so a
  // resumed agent can Read its own history. Only `legacy/current/...` carries
  // the canonical material the user is meant to see.
  const html = files.filter(
    (f) =>
      f.size > 0 &&
      f.path.toLowerCase().endsWith(".html") &&
      !f.path.startsWith("legacy/runs/") &&
      !isInternalWorkspacePath(f.path) &&
      !isInternalDeployPath(f.path),
  );
  const byPath = new Map(files.map((f) => [f.path, f]));
  const htmlByPath = new Map(html.map((f) => [f.path, f]));
  const out: ArtifactPreview[] = [];
  const downloads: ArtifactDownload[] = [];
  const items: ArtifactItem[] = [];
  const seen = new Set<string>();
  const seenDownloads = new Set<string>();
  let manifestPreferredPath: string | null = null;
  let preferredItem: ArtifactItem | null = null;

  function push(preview: ArtifactPreview): void {
    const file = htmlByPath.get(preview.path);
    if (!file || seen.has(preview.path)) return;
    if (hasBundleBoundaries && bundleRootForPath(preview.path, bundleRoots) !== preview.bundleRoot) return;
    seen.add(preview.path);
    const normalized = { ...previewForPath(preview.path, preview.kind, preview.bundleRoot), ...preview };
    out.push(normalized);
    const item = previewItem(normalized, file);
    items.push(item);
    if (manifestPreferredPath === preview.path && preferredItem === null) preferredItem = item;
  }

  function pushDownload(
    hint: ArtifactJsonHint | ArtifactDownload,
    manifestBundleRoot: string,
    chatScoped?: boolean,
  ): void {
    const path = resolveBundleArtifactPath(manifestBundleRoot, hint.path);
    if (!path || seenDownloads.has(path)) return;
    const bundleRoot = hasBundleBoundaries ? bundleRootForPath(path, bundleRoots) : manifestBundleRoot;
    if (bundleRoot !== manifestBundleRoot && !chatScoped) return;
    const file = byPath.get(path);
    if (!file || file.size <= 0 || !isDownloadableArtifactPath(path, true)) return;
    seenDownloads.add(path);
    const download: ArtifactDownload = {
      path,
      bundleRoot,
      label: typeof hint.label === "string" && hint.label.trim() ? hint.label.trim() : downloadLabelFromPath(path),
      mimeType: typeof hint.mimeType === "string" && hint.mimeType.trim() ? hint.mimeType.trim() : mimeTypeFor(file),
      size: file.size,
      source: path.startsWith("legacy/current/") ? "legacy_import" : "v2",
    };
    downloads.push(download);
    const item: ArtifactItem = {
      type: "download",
      path: download.path,
      bundleRoot,
      label: download.label,
      mimeType: download.mimeType,
      size: download.size,
      source: download.source,
    };
    items.push(item);
    if (manifestPreferredPath === path && preferredItem === null) preferredItem = item;
  }

  for (const entry of manifests) {
    const bundlePreferredPath = resolveBundleArtifactPath(entry.bundleRoot, entry.hints.preferredPath);
    if (manifestPreferredPath === null && bundlePreferredPath) manifestPreferredPath = bundlePreferredPath;

    for (const hint of entry.hints.previews ?? []) {
      for (const preview of normalizeHint(hint, entry.bundleRoot)) push(preview);
    }
    for (const hint of entry.hints.downloads ?? []) pushDownload(hint, entry.bundleRoot, entry.chatScoped);
    for (const hint of entry.hints.items ?? []) {
      if (isDownloadHint(hint)) pushDownload(hint, entry.bundleRoot, entry.chatScoped);
      else for (const preview of normalizeHint(hint, entry.bundleRoot)) push(preview);
    }
    if (bundlePreferredPath) {
      if (bundlePreferredPath.toLowerCase().endsWith(".html")) {
        for (const preview of normalizeHint({ path: entry.hints.preferredPath }, entry.bundleRoot)) push(preview);
      } else {
        pushDownload({ path: entry.hints.preferredPath }, entry.bundleRoot, entry.chatScoped);
      }
    }
  }

  const heuristicBundleRoots = hasBundleBoundaries ? fallbackBundleRoots : [""];
  for (const bundleRoot of heuristicBundleRoots) {
    const bundleHtml = html.filter(
      (file) => !hasBundleBoundaries || bundleRootForPath(file.path, bundleRoots) === bundleRoot,
    );
    const rootIndex = resolveBundleArtifactPath(bundleRoot, "index.html");
    if (rootIndex) push(previewForPath(rootIndex, "single", bundleRoot));
    for (const file of bundleHtml) {
      if (
        !isLegacyPath(file.path) &&
        !isPagePath(file.path, bundleRoot) &&
        !isSlidePath(file.path, bundleRoot) &&
        basename(relativePathWithinBundle(file.path, bundleRoot)).toLowerCase() === "index.html"
      ) {
        push(previewForPath(file.path, "single", bundleRoot));
      }
    }
    for (const file of bundleHtml) {
      if (!isLegacyPath(file.path) && isPagePath(file.path, bundleRoot)) {
        push(previewForPath(file.path, "page", bundleRoot));
      }
    }
    for (const file of bundleHtml) {
      if (!isLegacyPath(file.path) && isSlidePath(file.path, bundleRoot)) {
        push(previewForPath(file.path, "slide", bundleRoot));
      }
    }
    for (const file of bundleHtml) {
      if (isLegacyPath(file.path)) {
        push(previewForPath(file.path, classifyPath(file.path, bundleRoot), bundleRoot));
      }
    }
    for (const file of bundleHtml) {
      push(previewForPath(file.path, classifyPath(file.path, bundleRoot), bundleRoot));
    }
    for (const file of files) {
      if (
        (!hasBundleBoundaries || bundleRootForPath(file.path, bundleRoots) === bundleRoot) &&
        !seenDownloads.has(file.path) &&
        isDownloadableArtifactPath(file.path, false) &&
        file.size > 0
      ) {
        pushDownload({ path: relativePathWithinBundle(file.path, bundleRoot) }, bundleRoot);
      }
    }
  }

  if (!manifestPreferredPath) preferredItem = items[0] ?? null;

  return {
    previews: out,
    downloads,
    items,
    preferredPath: preferredItem?.type === "preview" ? preferredItem.path : null,
    preferredDownloadPath: preferredItem?.type === "download" ? preferredItem.path : null,
    preferredItem,
    manifestPreferredPath,
  };
}

async function readArtifactBundleManifests(
  tree: ArtifactDiscoveryTree,
  files: readonly WorkspaceFile[],
): Promise<ArtifactBundleManifestDiscovery> {
  const candidates = files.filter((file) => isArtifactBundleManifestPath(file.path));
  // Deliberately no log here. Discovery also serves the artifact-list endpoint,
  // which the chat refetches on every file change, so warning per read reported
  // a handful of broken manifests roughly 48,000 times a day and told nobody
  // which rule rejected them. The rejection is returned instead, and the turn
  // that produced the manifest names it once.
  const outcomes = await Promise.all(
    candidates.map(async (file): Promise<ArtifactBundleManifest | InvalidArtifactManifest> => {
      const parent = posix.dirname(file.path);
      const bundleRoot = parent === "." ? "" : parent;
      const parsed = await readArtifactManifestResult(tree, file.path);
      if (parsed.kind !== "valid") return { path: file.path, reason: parsed.reason };
      return { bundleRoot, hints: parsed.hints };
    }),
  );
  const invalidManifests = outcomes.filter((outcome): outcome is InvalidArtifactManifest => "reason" in outcome);
  return {
    manifests: outcomes.filter((outcome): outcome is ArtifactBundleManifest => !("reason" in outcome)),
    fallbackBundleRoots: invalidManifests.map((invalid) => {
      const parent = posix.dirname(invalid.path);
      return parent === "." ? "" : parent;
    }),
    invalidManifests,
  };
}

async function readLegacyArtifactJsonHints(tree: ArtifactDiscoveryTree): Promise<ArtifactDiscoveryHints> {
  // Compatibility only: earlier v2 branches wrote artifact.json. New writers
  // must use somic-artifacts.json so imported legacy and mixed artifacts have
  // enough metadata for the workspace UI.
  return (await readArtifactManifest(tree, "artifact.json")) ?? {};
}

async function readArtifactManifest(tree: ArtifactDiscoveryTree, path: string): Promise<ArtifactDiscoveryHints | null> {
  const parsed = await readArtifactManifestResult(tree, path);
  return parsed.kind === "valid" ? parsed.hints : null;
}

/**
 * An unreadable file is reported as `not_json` rather than a separate reason:
 * every caller here has already listed the path, so the only way the read fails
 * is the same "this is not a manifest we can use" outcome.
 */
async function readArtifactManifestResult(tree: ArtifactDiscoveryTree, path: string): Promise<ArtifactManifestParse> {
  try {
    return parseArtifactManifestResult(await tree.readText(path));
  } catch {
    return { kind: "invalid", reason: "not_json" };
  }
}

export interface ArtifactBundleBoundary {
  declaredSlidePaths: readonly string[] | null;
}

export async function inspectArtifactBundleBoundary(
  cwdPath: string,
  bundleRoot: string,
  options: ArtifactDiscoveryOptions = {},
): Promise<ArtifactBundleBoundary | null> {
  if (bundleRoot && normalizeArtifactPath(bundleRoot) !== bundleRoot) return null;
  if (!bundleRoot && options.chatContextRoot) {
    const scopedManifest = await readScopedArtifactManifest(cwdPath, options.chatContextRoot);
    if (scopedManifest.kind === "valid") {
      return {
        declaredSlidePaths: declaredManifestSlidePaths({ bundleRoot, hints: scopedManifest.hints }),
      };
    }
    if (scopedManifest.kind === "invalid") return { declaredSlidePaths: null };
  }
  const manifestRelativePath = bundleRoot ? `${bundleRoot}/${ARTIFACT_MANIFEST_FILE}` : ARTIFACT_MANIFEST_FILE;
  if (!isArtifactBundleManifestPath(manifestRelativePath)) return null;
  if (options.tree) {
    // Files cannot tell a missing manifest from an unreadable one; both declare no slide list.
    const text = await options.tree.readText(manifestRelativePath).catch(() => null);
    if (text === null) return null;
    const hints = parseArtifactManifest(text);
    return { declaredSlidePaths: hints ? declaredManifestSlidePaths({ bundleRoot, hints }) : null };
  }

  let cwdHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    cwdHandle = await open(cwdPath, DIRECTORY_OPEN_FLAGS);
    const result = readFileAtBoundedResult(cwdHandle.fd, manifestRelativePath, WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES);
    if (result.kind === "absent") return null;
    if (result.kind === "untrusted") return { declaredSlidePaths: null };
    const hints = parseArtifactManifest(result.data.toString("utf-8"));
    return {
      declaredSlidePaths: hints ? declaredManifestSlidePaths({ bundleRoot, hints }) : null,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    return { declaredSlidePaths: null };
  } finally {
    await cwdHandle?.close();
  }
}

/**
 * Why a manifest was rejected, named with the rule that rejected it.
 *
 * `somic-artifacts.json` is written by the agent from prose instructions in the
 * skills, so a rejection is the model and this validator disagreeing about the
 * contract. Without the rule's name nobody can tell which half to fix, and the
 * fallback hides the disagreement from everyone.
 */
export type ArtifactManifestRejection =
  | "not_json"
  | "not_an_object"
  | "previews_not_hints"
  | "downloads_not_hints"
  | "items_not_hints"
  | "preview_not_a_hint"
  | "download_not_a_hint"
  | "preferred_path_unsafe";

type ArtifactManifestParse =
  | { kind: "valid"; hints: ArtifactDiscoveryHints }
  | { kind: "invalid"; reason: ArtifactManifestRejection };

function parseArtifactManifest(raw: string): ArtifactDiscoveryHints | null {
  const parsed = parseArtifactManifestResult(raw);
  return parsed.kind === "valid" ? parsed.hints : null;
}

function parseArtifactManifestResult(raw: string): ArtifactManifestParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { kind: "invalid", reason: "not_json" };
  }
  const previews: ArtifactJsonHint[] = [];
  const downloads: ArtifactJsonHint[] = [];
  const items: ArtifactJsonHint[] = [];
  let preferredPath: string | null = null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", reason: "not_an_object" };
  }
  const obj = parsed as Record<string, unknown>;
  const parsedPreviews = parseArtifactHintArray(obj.previews);
  const parsedDownloads = parseArtifactHintArray(obj.downloads);
  const parsedItems = parseArtifactHintArray(obj.items);
  const preview = parseOptionalArtifactHint(obj.preview);
  const download = parseOptionalArtifactHint(obj.download);
  if (parsedPreviews === null) return { kind: "invalid", reason: "previews_not_hints" };
  if (parsedDownloads === null) return { kind: "invalid", reason: "downloads_not_hints" };
  if (parsedItems === null) return { kind: "invalid", reason: "items_not_hints" };
  if (preview === false) return { kind: "invalid", reason: "preview_not_a_hint" };
  if (download === false) return { kind: "invalid", reason: "download_not_a_hint" };
  previews.push(...parsedPreviews, ...(preview ? [preview] : []));
  downloads.push(...parsedDownloads, ...(download ? [download] : []));
  items.push(...parsedItems);
  if (obj.preferredPath !== undefined && obj.preferredPath !== null && !isSafeArtifactManifestPath(obj.preferredPath)) {
    return { kind: "invalid", reason: "preferred_path_unsafe" };
  }
  if (typeof obj.preferredPath === "string") preferredPath = obj.preferredPath;
  return { kind: "valid", hints: { previews, downloads, items, preferredPath } };
}

function parseArtifactHintArray(raw: unknown): ArtifactJsonHint[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every(isArtifactJsonHint)) return null;
  return raw;
}

function parseOptionalArtifactHint(raw: unknown): ArtifactJsonHint | null | false {
  if (raw === undefined || raw === null) return null;
  return isArtifactJsonHint(raw) ? raw : false;
}

function isArtifactJsonHint(raw: unknown): raw is ArtifactJsonHint {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const hint = raw as Record<string, unknown>;
  if (!isSafeArtifactManifestPath(hint.path)) return false;
  if (
    hint.kind !== undefined &&
    hint.kind !== "single" &&
    hint.kind !== "page" &&
    hint.kind !== "slide" &&
    hint.kind !== "html" &&
    hint.kind !== "download"
  ) {
    return false;
  }
  if (hint.type !== undefined && hint.type !== "preview" && hint.type !== "download") return false;
  if (hint.source !== undefined && hint.source !== "v2" && hint.source !== "legacy_import") return false;
  for (const field of ["label", "group", "pageSlug", "mimeType"] as const) {
    if (hint[field] !== undefined && typeof hint[field] !== "string") return false;
  }
  if (hint.slideIndex !== undefined && (!Number.isSafeInteger(hint.slideIndex) || Number(hint.slideIndex) <= 0)) {
    return false;
  }
  const canonicalSlideIndex = canonicalArtifactSlideIndex(hint.path);
  if (
    canonicalSlideIndex !== null &&
    hint.slideIndex !== undefined &&
    Number(hint.slideIndex) !== canonicalSlideIndex
  ) {
    return false;
  }
  return true;
}

function isSafeArtifactManifestPath(raw: unknown): raw is string {
  return typeof raw === "string" && !raw.startsWith("/") && normalizeArtifactPath(raw) !== null;
}

function declaredManifestSlidePaths(manifest: ArtifactBundleManifest): string[] {
  const declaredHints = [
    ...(manifest.hints.previews ?? []),
    ...(manifest.hints.items ?? []).filter((hint) => !isDownloadHint(hint)),
    ...(manifest.hints.preferredPath ? [{ path: manifest.hints.preferredPath }] : []),
  ];
  return [
    ...new Set(
      declaredHints.flatMap((hint) =>
        normalizeHint(hint, manifest.bundleRoot).flatMap((preview) =>
          preview.kind === "slide" ? [relativePathWithinBundle(preview.path, manifest.bundleRoot)] : [],
        ),
      ),
    ),
  ];
}

export function canonicalArtifactSlideIndex(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const normalized = normalizeArtifactPath(raw);
  const match = normalized ? /^slides\/slide-(\d{2,3})\/index\.html$/i.exec(normalized) : null;
  if (!match?.[1]) return null;
  const index = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(index) && index > 0 ? index : null;
}

function normalizeHint(raw: ArtifactJsonHint, bundleRoot: string): ArtifactPreview[] {
  const path = resolveBundleArtifactPath(bundleRoot, raw.path);
  if (!path || !path.toLowerCase().endsWith(".html")) return [];
  const classifiedKind = classifyPath(path, bundleRoot);
  const hintedKind =
    raw.kind === "slide" || raw.kind === "page" || raw.kind === "single" || raw.kind === "html"
      ? raw.kind
      : classifiedKind;
  // Canonical path structure is the artifact contract. A generic or stale
  // manifest hint must not erase slide/page semantics, because the UI derives
  // grouped navigation exclusively from these normalized kinds.
  const kind = classifiedKind === "slide" || classifiedKind === "page" ? classifiedKind : hintedKind;
  const preview = previewForPath(path, kind, bundleRoot);
  return [
    {
      ...preview,
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : preview.label,
      group: typeof raw.group === "string" && raw.group.trim() ? raw.group.trim() : preview.group,
      ...(kind === "page"
        ? {
            pageSlug:
              typeof raw.pageSlug === "string" && raw.pageSlug.trim()
                ? raw.pageSlug.trim()
                : pageSlugFromPath(path, bundleRoot),
          }
        : {}),
      ...(kind === "slide"
        ? {
            slideIndex:
              slideIndexFromPath(path, bundleRoot) ??
              (Number.isInteger(raw.slideIndex) && Number(raw.slideIndex) > 0 ? Number(raw.slideIndex) : undefined),
          }
        : {}),
      source: raw.source === "legacy_import" ? "legacy_import" : preview.source,
    },
  ];
}

function isDownloadHint(raw: ArtifactJsonHint): boolean {
  return raw.type === "download" || raw.kind === "download";
}

function previewItem(preview: ArtifactPreview, file: WorkspaceFile): ArtifactItem {
  return {
    type: "preview",
    path: preview.path,
    bundleRoot: preview.bundleRoot,
    label: preview.label,
    mimeType: mimeTypeFor(file),
    size: file.size,
    source: preview.source,
    previewKind: preview.kind,
    pageSlug: preview.pageSlug,
    slideIndex: preview.slideIndex,
    group: preview.group,
  };
}

function isDownloadableArtifactPath(path: string, explicitlyNamed: boolean): boolean {
  if (!path || path.toLowerCase().endsWith(".html")) return false;
  if (path.startsWith("legacy/runs/") || isInternalWorkspacePath(path) || isInternalDeployPath(path)) return false;
  if (path === "brief.md" || path === "design.md" || path === WORKSPACE_SEED_MANIFEST_FILE) return false;
  if (explicitlyNamed) return true;
  return /\.(?:zip|pdf|pptx|docx|xlsx|csv)$/i.test(path);
}

function mimeTypeFor(file: WorkspaceFile): string {
  return file.mimeType && file.mimeType !== "application/octet-stream" ? file.mimeType : mimeFromPath(file.path);
}

function downloadLabelFromPath(path: string): string {
  return basename(stripLegacyPrefix(path));
}

function normalizeArtifactPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const stripped = raw.trim().replace(/^\/+/, "");
  if (!stripped || stripped === "." || stripped === "..") return null;
  const normalized = posix.normalize(stripped).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

export function buildArtifactDownloadUrl(sessionId: string, path: string): string {
  const encodedPath = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `/agent/sessions/${encodeURIComponent(sessionId)}/files/${encodedPath}/download`;
}

export function withArtifactDownloadUrls(result: ArtifactDiscoveryResult, sessionId: string): ArtifactDiscoveryResult {
  const urlByPath = new Map<string, string>();
  const downloads = result.downloads.map((download) => {
    const downloadUrl = buildArtifactDownloadUrl(sessionId, download.path);
    urlByPath.set(download.path, downloadUrl);
    return { ...download, downloadUrl };
  });
  const items = result.items.map((item) =>
    item.type === "download"
      ? { ...item, downloadUrl: urlByPath.get(item.path) ?? buildArtifactDownloadUrl(sessionId, item.path) }
      : item,
  );
  const preferredItem =
    result.preferredItem?.type === "download"
      ? {
          ...result.preferredItem,
          downloadUrl:
            urlByPath.get(result.preferredItem.path) ?? buildArtifactDownloadUrl(sessionId, result.preferredItem.path),
        }
      : result.preferredItem;
  return { ...result, downloads, items, preferredItem };
}

function classifyPath(path: string, bundleRoot: string): ArtifactPreviewKind {
  const canonical = stripLegacyPrefix(relativePathWithinBundle(path, bundleRoot));
  if (canonical === "index.html") return "single";
  if (isSlidePath(path, bundleRoot)) return "slide";
  if (isPagePath(path, bundleRoot)) return "page";
  return "html";
}

function isSlidePath(path: string, bundleRoot: string): boolean {
  const canonical = stripLegacyPrefix(relativePathWithinBundle(path, bundleRoot));
  return (
    canonical.startsWith("slides/") && (canonical.endsWith("/index.html") || basename(canonical).endsWith(".html"))
  );
}

function isPagePath(path: string, bundleRoot: string): boolean {
  const canonical = stripLegacyPrefix(relativePathWithinBundle(path, bundleRoot));
  return canonical.startsWith("pages/") && basename(canonical).endsWith(".html");
}

function isLegacyPath(path: string): boolean {
  return path.startsWith("legacy/current/");
}

function isInternalDeployPath(path: string): boolean {
  return path.startsWith("artifacts/deploys/");
}

function isInternalWorkspacePath(path: string): boolean {
  return path.split("/").some((part) => part.startsWith("."));
}

function previewForPath(path: string, kind: ArtifactPreviewKind, bundleRoot: string): ArtifactPreview {
  const source = isLegacyPath(path) ? "legacy_import" : "v2";
  const preview: ArtifactPreview = {
    path,
    bundleRoot,
    kind,
    label: labelFromPath(path, bundleRoot),
    source,
  };
  if (source === "legacy_import") preview.group = "legacy";
  if (kind === "page") preview.pageSlug = pageSlugFromPath(path, bundleRoot);
  if (kind === "slide") {
    preview.group = preview.group ?? "slides";
    preview.slideIndex = slideIndexFromPath(path, bundleRoot);
  }
  return preview;
}

function labelFromPath(path: string, bundleRoot: string): string {
  const canonical = stripLegacyPrefix(relativePathWithinBundle(path, bundleRoot));
  if (isLegacyPath(path) && canonical === "index.html") return "Imported preview";
  if (canonical === "index.html") return "index";
  const dir = dirname(canonical);
  if (basename(canonical) === "index.html" && dir !== ".") return basename(dir);
  return basename(canonical, ".html");
}

function pageSlugFromPath(path: string, bundleRoot: string): string {
  const canonical = stripLegacyPrefix(relativePathWithinBundle(path, bundleRoot));
  const withoutPages = canonical.replace(/^pages\//, "");
  if (withoutPages.endsWith("/index.html")) return dirname(withoutPages);
  return basename(withoutPages, ".html");
}

function slideIndexFromPath(path: string, bundleRoot: string): number | undefined {
  const canonical = stripLegacyPrefix(relativePathWithinBundle(path, bundleRoot));
  const match = /(?:^|\/)slide-(\d+)(?:\/|\.html$)/i.exec(canonical);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function stripLegacyPrefix(path: string): string {
  return path.replace(/^legacy\/current\//, "");
}

function isArtifactBundleManifestPath(path: string): boolean {
  if (posix.basename(path) !== ARTIFACT_MANIFEST_FILE) return false;
  const parent = posix.dirname(path);
  if (parent === ".") return true;
  const parts = parent.split("/");
  if (parts.length > MAX_ARTIFACT_BUNDLE_DEPTH) return false;
  if (parts.some((part) => part.startsWith(".") || EXCLUDED_ARTIFACT_BUNDLE_DIRS.has(part))) return false;
  return !(parts[0] === "artifacts" && parts[1] === "deploys");
}

function resolveBundleArtifactPath(bundleRoot: string, raw: unknown): string | null {
  const normalized = normalizeArtifactPath(raw);
  if (!normalized) return null;
  // A nested manifest is bundle-relative, yet the root/chat manifest is
  // workspace-relative and thin-lane CLIs never see the nested rule, so agents
  // also write "<bundle>/slides/...". Both spellings name one file; prefixing
  // blindly made "<bundle>/<bundle>/slides/..." and failed the turn. The one
  // spelling this cannot express is a child folder repeating the bundle path.
  const relativePath = relativePathWithinBundle(normalized, bundleRoot);
  return bundleRoot ? `${bundleRoot}/${relativePath}` : relativePath;
}

export function relativePathWithinBundle(path: string, bundleRoot: string): string {
  if (!bundleRoot) return path;
  const prefix = `${bundleRoot}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function bundleRootForPath(path: string, bundleRoots: readonly string[]): string {
  let owner = "";
  for (const bundleRoot of bundleRoots) {
    if (!bundleRoot) continue;
    if ((path === bundleRoot || path.startsWith(`${bundleRoot}/`)) && bundleRoot.length > owner.length) {
      owner = bundleRoot;
    }
  }
  return owner;
}
