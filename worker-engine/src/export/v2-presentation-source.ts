import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { posix } from "node:path";
import { relativePathWithinBundle } from "@/agent/artifact-discovery.ts";
import { openInitializedChatContextFd } from "@/agent/chat-context.ts";
import { DIRECTORY_OPEN_FLAGS, openExistingDirectoryPathAt, readFileAtBoundedResult } from "@/agent/directory-fd.ts";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import type { AgentSession } from "@/agent/session.ts";
import { resolveClaimedWorkspaceMode, resolveExistingChatContextForTaskWorkspace } from "@/agent/workspace.ts";
import { ARTIFACT_MANIFEST_FILE, WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES } from "@/agent/workspace-platform-files.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createProjectTreeFilesSource,
  type ProjectTreeFilesSource,
  sessionTreeIsOnDrive,
} from "@/project-files/project-tree-files-source.ts";
import { WorkerError } from "@/shared/errors.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";

const SYNTHETIC_ORIGIN = "https://presentation-export.invalid";
const MAX_BUNDLE_ROOT_BYTES = 1024;
const MAX_BUNDLE_DEPTH = 6;
const MAX_SLIDES = 30;
const MAX_BODY_BYTES = 4 * 1024;
const MAX_ORDER_BYTES = 256 * 1024;
const MAX_SLIDE_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 200 * 1024 * 1024;
const MAX_ASSET_PATH_BYTES = 4096;
const MAX_ASSET_PATH_DEPTH = 32;
const DENIED_BUNDLE_COMPONENTS = new Set(["node_modules", "artifacts", "deploys"]);

type PresentationSourceErrorCode =
  | "PRESENTATION_SOURCE_NOT_FOUND"
  | "PRESENTATION_SOURCE_INVALID"
  | "PRESENTATION_SOURCE_CHANGED";

export class PresentationSourceError extends WorkerError {
  constructor(code: PresentationSourceErrorCode) {
    const status = code === "PRESENTATION_SOURCE_CHANGED" ? 409 : code === "PRESENTATION_SOURCE_INVALID" ? 422 : 404;
    const message =
      code === "PRESENTATION_SOURCE_CHANGED"
        ? "The presentation changed while it was being exported. Try again."
        : code === "PRESENTATION_SOURCE_INVALID"
          ? "The persisted presentation source is invalid."
          : "The persisted presentation source was not found.";
    super(message, code, status);
    this.name = "PresentationSourceError";
  }
}

export interface V2PresentationSlide {
  workspacePath: string;
  html: string;
  baseHref: string;
}

export interface V2PresentationAsset {
  body: Uint8Array;
  contentType: string;
}

export interface V2PresentationSource {
  bundleRoot: string;
  slides: readonly V2PresentationSlide[];
  resolveAsset(url: string): Promise<V2PresentationAsset | null>;
  assertUnchanged(): Promise<void>;
  close(): void;
}

interface V2PresentationSourceDeps {
  resolveChatContext?: typeof resolveExistingChatContextForTaskWorkspace;
  openChatContextFd?: typeof openInitializedChatContextFd;
  storage?: Pick<StorageDriver, "head" | "getStream">;
}

/** One bounded read of a tree path: the host folder by descriptor, or Files for a Drive project. */
type TreeRead = (
  path: string,
  maxBytes: number,
) => Promise<{ kind: "data"; data: Buffer } | { kind: "absent" } | { kind: "untrusted" }>;

interface SourceSnapshot {
  read: TreeRead;
  path: string;
  maxBytes: number;
  digest: string | null;
}

function fdRead(fd: number): TreeRead {
  return async (path, maxBytes) => readFileAtBoundedResult(fd, path, maxBytes);
}

/** Files answers absent for a missing, unreadable or over-limit file; each is "not this bundle" here. */
function filesRead(files: ProjectTreeFilesSource, prefix: string): TreeRead {
  return async (path, maxBytes) => {
    const data = await files.read(prefix ? `${prefix}/${path}` : path, maxBytes);
    return data ? { kind: "data", data } : { kind: "absent" };
  };
}

interface ManifestSlide {
  relativePath: string;
  workspacePath: string;
  nestedBundleRoot: string;
}

interface ParsedSlidePath {
  slideIndex: number;
  nestedBundleRoot: string;
}

function invalid(): never {
  throw new PresentationSourceError("PRESENTATION_SOURCE_INVALID");
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateBundleRoot(raw: string): string {
  if (Buffer.byteLength(raw) > MAX_BUNDLE_ROOT_BYTES || raw.includes("\0") || raw.includes("\\")) invalid();
  if (/%(?:2f|5c)/i.test(raw)) invalid();
  if (raw === "") return "";
  if (raw.startsWith("/") || raw.endsWith("/")) invalid();
  const components = raw.split("/");
  if (components.length > MAX_BUNDLE_DEPTH) invalid();
  for (const component of components) {
    if (!component || component === "." || component === ".." || component.startsWith(".")) invalid();
    if (DENIED_BUNDLE_COMPONENTS.has(component.toLowerCase())) invalid();
  }
  return components.join("/");
}

function parseSlidePath(raw: string, allowNestedBundle: boolean): ParsedSlidePath {
  const match = /^(?:(.+)\/)?slides\/slide-(\d{2,3})\/index\.html$/.exec(raw);
  if (!match?.[2]) invalid();
  const nestedBundle = match[1] ?? "";
  if (nestedBundle) {
    if (!allowNestedBundle) invalid();
    validateBundleRoot(nestedBundle);
  }
  const slideIndex = Number(match[2]);
  if (!Number.isInteger(slideIndex) || slideIndex < 1) invalid();
  return { slideIndex, nestedBundleRoot: nestedBundle };
}

function parseManifest(bytes: Uint8Array, bundleRoot: string): ManifestSlide[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid();
  const previews = (parsed as Record<string, unknown>).previews;
  if (!Array.isArray(previews) || previews.length < 1 || previews.length > MAX_SLIDES) invalid();
  const seen = new Set<string>();
  return previews.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
    const preview = raw as Record<string, unknown>;
    if (preview.kind !== "slide" || typeof preview.path !== "string") invalid();
    const relativePath = relativePathWithinBundle(preview.path, bundleRoot);
    const { slideIndex, nestedBundleRoot } = parseSlidePath(relativePath, !bundleRoot);
    if (preview.slideIndex !== undefined && preview.slideIndex !== slideIndex) invalid();
    const workspacePath = bundleRoot ? `${bundleRoot}/${relativePath}` : relativePath;
    if (seen.has(workspacePath)) invalid();
    seen.add(workspacePath);
    return { relativePath, workspacePath, nestedBundleRoot };
  });
}

function parseOrder(bytes: Uint8Array, manifest: readonly ManifestSlide[], bundleRoot: string): ManifestSlide[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid();
  const object = parsed as Record<string, unknown>;
  if (object.version !== 1 || !Array.isArray(object.order) || !object.order.every((item) => typeof item === "string")) {
    invalid();
  }
  const byPath = new Map(manifest.map((slide) => [slide.workspacePath, slide]));
  const seen = new Set<string>();
  const ordered: ManifestSlide[] = [];
  for (const path of object.order as string[]) {
    if (seen.has(path)) invalid();
    seen.add(path);
    if (bundleRoot) {
      const prefix = `${bundleRoot}/`;
      if (!path.startsWith(prefix)) invalid();
      parseSlidePath(path.slice(prefix.length), false);
    } else {
      parseSlidePath(path, true);
    }
    const slide = byPath.get(path);
    if (slide) ordered.push(slide);
  }
  for (const slide of manifest) if (!seen.has(slide.workspacePath)) ordered.push(slide);
  return ordered;
}

function encodedDirectoryUrl(workspacePath: string): string {
  const directory = posix.dirname(workspacePath);
  const encoded = directory.split("/").map(encodeURIComponent).join("/");
  return `${SYNTHETIC_ORIGIN}/${encoded}/`;
}

async function snapshotRead(
  read: TreeRead,
  path: string,
  maxBytes: number,
  snapshots: SourceSnapshot[],
  missingCode: PresentationSourceErrorCode,
): Promise<Buffer> {
  const result = await read(path, maxBytes);
  if (result.kind === "absent") throw new PresentationSourceError(missingCode);
  if (result.kind === "untrusted") invalid();
  snapshots.push({ read, path, maxBytes, digest: digest(result.data) });
  return result.data;
}

export async function openV2PresentationSource(
  input: {
    pool: PgPool;
    session: AgentSession;
    bundleRoot: string;
  },
  deps: V2PresentationSourceDeps = {},
): Promise<V2PresentationSource> {
  const bundleRoot = validateBundleRoot(input.bundleRoot);
  const snapshots: SourceSnapshot[] = [];
  const assetCache = new Map<string, V2PresentationAsset>();
  let totalAssetBytes = 0;
  let closed = false;
  let bundleFd: number | null = null;
  let contextFd: number | null = null;
  let workspaceFd: number | null = null;
  const taskResult = await input.pool.query<{ project_id: string | null }>(
    "SELECT project_id FROM tasks WHERE id = $1",
    [input.session.task_id],
  );
  const task = taskResult.rows[0];
  // A Drive project's host folder is empty or a frozen old copy: its slides are read from Files.
  const files =
    task?.project_id && (await sessionTreeIsOnDrive(task.project_id, input.session.cwd_path))
      ? createProjectTreeFilesSource(input.pool, deps.storage ?? getStorageDriver(), task.project_id)
      : null;
  if (!files) {
    try {
      workspaceFd = openSync(input.session.cwd_path, DIRECTORY_OPEN_FLAGS);
    } catch {
      throw new PresentationSourceError("PRESENTATION_SOURCE_NOT_FOUND");
    }
  }

  try {
    let readBundle: TreeRead;
    let readWorkspace: TreeRead;
    if (files) {
      readBundle = filesRead(files, bundleRoot);
      readWorkspace = filesRead(files, "");
    } else {
      const hostFd = workspaceFd as number;
      bundleFd = openExistingDirectoryPathAt(hostFd, bundleRoot || null);
      if (bundleFd === null) throw new PresentationSourceError("PRESENTATION_SOURCE_NOT_FOUND");
      readBundle = fdRead(bundleFd);
      readWorkspace = fdRead(hostFd);
    }

    let readManifest = readBundle;
    if (!bundleRoot) {
      if (!task) throw new PresentationSourceError("PRESENTATION_SOURCE_NOT_FOUND");
      if (resolveClaimedWorkspaceMode(input.session.task_id, task.project_id, input.session.cwd_path) === "project") {
        const contextRoot = await (deps.resolveChatContext ?? resolveExistingChatContextForTaskWorkspace)(
          input.pool,
          input.session.task_id,
          input.session.cwd_path,
        );
        if (!contextRoot) throw new PresentationSourceError("PRESENTATION_SOURCE_NOT_FOUND");
        contextFd = await (deps.openChatContextFd ?? openInitializedChatContextFd)(
          input.session.cwd_path,
          contextRoot,
        ).catch(() => null);
        if (contextFd === null) throw new PresentationSourceError("PRESENTATION_SOURCE_NOT_FOUND");
        readManifest = fdRead(contextFd);
      }
    }

    const manifestBytes = await snapshotRead(
      readManifest,
      ARTIFACT_MANIFEST_FILE,
      WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
      snapshots,
      "PRESENTATION_SOURCE_NOT_FOUND",
    );
    const manifestSlides = parseManifest(manifestBytes, bundleRoot);
    const nestedBundleRoots = new Set(manifestSlides.map((slide) => slide.nestedBundleRoot));
    if (nestedBundleRoots.size !== 1) invalid();
    const assetRoot = bundleRoot || manifestSlides[0]?.nestedBundleRoot || "";
    const orderResult = await readBundle(".somic/slide-order.json", MAX_ORDER_BYTES);
    let orderedSlides = manifestSlides;
    if (orderResult.kind === "data") {
      snapshots.push({
        read: readBundle,
        path: ".somic/slide-order.json",
        maxBytes: MAX_ORDER_BYTES,
        digest: digest(orderResult.data),
      });
      orderedSlides = parseOrder(orderResult.data, manifestSlides, bundleRoot);
    } else if (orderResult.kind === "absent") {
      snapshots.push({ read: readBundle, path: ".somic/slide-order.json", maxBytes: MAX_ORDER_BYTES, digest: null });
    } else invalid();

    const slides: V2PresentationSlide[] = [];
    for (const slide of orderedSlides) {
      const bytes = await snapshotRead(
        readBundle,
        slide.relativePath,
        MAX_SLIDE_BYTES,
        snapshots,
        "PRESENTATION_SOURCE_INVALID",
      );
      if (bytes.byteLength === 0) invalid();
      slides.push({
        workspacePath: slide.workspacePath,
        html: bytes.toString("utf8"),
        baseHref: encodedDirectoryUrl(slide.workspacePath),
      });
    }

    const close = () => {
      if (closed) return;
      closed = true;
      if (contextFd !== null) closeSync(contextFd);
      if (bundleFd !== null) closeSync(bundleFd);
      if (workspaceFd !== null) closeSync(workspaceFd);
    };

    return {
      bundleRoot,
      slides,
      async resolveAsset(rawUrl) {
        if (closed) return null;
        let url: URL;
        try {
          url = new URL(rawUrl);
        } catch {
          return null;
        }
        if (url.origin !== SYNTHETIC_ORIGIN || url.username || url.password) return null;
        let candidate: string;
        try {
          candidate = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
        } catch {
          return null;
        }
        if (
          !candidate ||
          Buffer.byteLength(candidate) > MAX_ASSET_PATH_BYTES ||
          candidate.includes("\\") ||
          candidate.includes("\0")
        )
          return null;
        const segments = candidate.split("/");
        if (
          segments.length > MAX_ASSET_PATH_DEPTH ||
          segments.some(
            (segment) =>
              !segment ||
              segment === "." ||
              segment === ".." ||
              segment.startsWith(".") ||
              DENIED_BUNDLE_COMPONENTS.has(segment.toLowerCase()),
          )
        )
          return null;
        candidate = posix.normalize(candidate);
        if (assetRoot && candidate !== assetRoot && !candidate.startsWith(`${assetRoot}/`)) return null;
        const cached = assetCache.get(candidate);
        if (cached) return cached;
        const result = await readWorkspace(candidate, MAX_ASSET_BYTES);
        if (result.kind !== "data") return null;
        totalAssetBytes += result.data.byteLength;
        if (totalAssetBytes > MAX_TOTAL_ASSET_BYTES) invalid();
        snapshots.push({
          read: readWorkspace,
          path: candidate,
          maxBytes: MAX_ASSET_BYTES,
          digest: digest(result.data),
        });
        const asset = { body: new Uint8Array(result.data), contentType: mimeFromPath(candidate) };
        assetCache.set(candidate, asset);
        return asset;
      },
      async assertUnchanged() {
        if (closed) throw new PresentationSourceError("PRESENTATION_SOURCE_CHANGED");
        for (const snapshot of snapshots) {
          const current = await snapshot.read(snapshot.path, snapshot.maxBytes);
          if (snapshot.digest === null) {
            if (current.kind !== "absent") throw new PresentationSourceError("PRESENTATION_SOURCE_CHANGED");
          } else if (current.kind !== "data" || digest(current.data) !== snapshot.digest) {
            throw new PresentationSourceError("PRESENTATION_SOURCE_CHANGED");
          }
        }
      },
      close,
    };
  } catch (error) {
    if (contextFd !== null) closeSync(contextFd);
    if (bundleFd !== null) closeSync(bundleFd);
    if (workspaceFd !== null) closeSync(workspaceFd);
    if (error instanceof PresentationSourceError) throw error;
    throw new PresentationSourceError("PRESENTATION_SOURCE_INVALID");
  }
}

export const V2_PRESENTATION_EXPORT_BODY_MAX_BYTES = MAX_BODY_BYTES;
