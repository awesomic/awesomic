/**
 * Private task-preview capture primitives.
 *
 * Preview navigation deliberately never uses the worker's HTTP server. Files are
 * fulfilled from the session cwd (or an already-authorized durable reader) under a
 * synthetic origin, so Chromium receives neither a user session nor credentials.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Browser, BrowserContext, Route } from "playwright-core";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import { realPathInside, sanitizeRel } from "@/api/routes/agent-cwd-paths.ts";
import { openConfinedContext } from "@/tools/browser/egress-guard.ts";
import {
  type CleanupOutcome,
  cleanupPlaywrightContext,
  runPageRealmCallWithDeadline,
} from "@/tools/browser/page-realm-deadline.ts";
import { createSharedHeadlessChromium } from "@/tools/playwright-launch.ts";

/** Non-routable by design; do not replace with an API or artifact-server origin. */
export const TASK_PREVIEW_ORIGIN = "http://task-preview.internal";
export const TASK_PREVIEW_VIEWPORT = { width: 1200, height: 900 } as const;
export const MAX_TASK_PREVIEW_JPEG_BYTES = 2 * 1024 * 1024;
export const MAX_CONCURRENT_TASK_PREVIEW_CAPTURES = 2;
export const MAX_TASK_PREVIEW_COLLAGE_IMAGES = 5;

const VIRTUAL_COVER_PATH = "__task_preview_cover__.html";
const CONTENT_KIND_ORDER = ["html", "image", "markdown", "data", "pdf", "video", "code"] as const;

export type TaskPreviewContentKind = (typeof CONTENT_KIND_ORDER)[number];

export interface TaskPreviewArtifact {
  path: string;
  mimeType?: string | null;
  previewKind?: "single" | "page" | "slide" | "html" | null;
}

export interface TaskPreviewDurableFile {
  bytes: Buffer;
  mimeType?: string | null;
}

export type ReadTaskPreviewDurableFile = (safePath: string) => Promise<TaskPreviewDurableFile | null>;

export interface TaskPreviewRouteInput {
  cwdPath: string;
  readDurableFile?: ReadTaskPreviewDurableFile;
  /** The tree lives in Files (a Drive project): serve every file from `readDurableFile`, never the host folder. */
  treeInFiles?: boolean;
  virtualDocuments?: ReadonlyMap<string, { body: string; contentType?: string }>;
}

export interface TaskPreviewCaptureInput extends TaskPreviewRouteInput {
  /** Recorded by the caller with the final preview row; never put into a URL. */
  sessionId: string;
  /** Preferred renderable artifact. Required unless the task owns an image. */
  relPath?: string | null;
  artifacts?: readonly TaskPreviewArtifact[];
  browser?: Browser;
}

export type TaskPreviewImageSelection =
  | { kind: "none"; paths: readonly [] }
  | { kind: "direct"; paths: readonly [string] }
  | { kind: "collage"; paths: readonly [string, ...string[]] };

export type TaskPreviewCaptureResult =
  | { status: "ready"; jpeg: Buffer; source: "screenshot" | "collage"; sourcePath: string }
  | { status: "blank"; source: "screenshot" | "collage"; sourcePath: string };

export class TaskPreviewCaptureError extends Error {
  constructor(
    message: string,
    readonly code: "TOO_LARGE" | "NO_SOURCE",
  ) {
    super(message);
    this.name = "TaskPreviewCaptureError";
  }
}

export function assertTaskPreviewJpegSize(jpeg: Uint8Array): void {
  if (jpeg.byteLength > MAX_TASK_PREVIEW_JPEG_BYTES) {
    throw new TaskPreviewCaptureError(
      `Task preview JPEG exceeded ${MAX_TASK_PREVIEW_JPEG_BYTES} byte ceiling`,
      "TOO_LARGE",
    );
  }
}

/** Purely classify sampled JPEG luminance. Dark work is intentionally never blank. */
export function classifyLuminanceSamples(samples: readonly number[]): "blank" | "not_blank" {
  if (samples.length === 0) return "blank";
  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const mean = samples.reduce((total, sample) => total + sample, 0) / samples.length;
  const variance = samples.reduce((total, sample) => total + (sample - mean) ** 2, 0) / samples.length;
  const dominant = samples.filter((sample) => sample >= 248).length / samples.length;

  // A white, almost-uniform frame is the broken-render symptom. Black is a
  // legitimate visual choice, so whiteness is part of the verdict by design.
  return min >= 248 && max - min <= 4 && variance <= 4 && dominant >= 0.98 ? "blank" : "not_blank";
}

/** Ordered and de-duplicated display kinds; unknown MIME values intentionally add nothing. */
export function deriveContentKinds(artifacts: readonly TaskPreviewArtifact[]): TaskPreviewContentKind[] {
  const kinds = new Set<TaskPreviewContentKind>();
  for (const artifact of artifacts) {
    const mime = artifact.mimeType?.toLowerCase() ?? "";
    if (artifact.previewKind && ["single", "page", "slide", "html"].includes(artifact.previewKind)) kinds.add("html");
    if (mime === "text/html" || mime === "application/xhtml+xml") kinds.add("html");
    else if (mime.startsWith("image/")) kinds.add("image");
    else if (mime === "text/markdown" || mime === "text/x-markdown") kinds.add("markdown");
    else if (
      mime === "application/json" ||
      mime === "application/geo+json" ||
      mime === "text/csv" ||
      mime === "application/vnd.ms-excel" ||
      mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
      kinds.add("data");
    else if (mime === "application/pdf") kinds.add("pdf");
    else if (mime.startsWith("video/")) kinds.add("video");
    else if (
      mime === "application/javascript" ||
      mime === "application/typescript" ||
      mime === "text/css" ||
      mime === "text/x-python" ||
      mime === "text/x-java-source"
    )
      kinds.add("code");
  }
  return CONTENT_KIND_ORDER.filter((kind) => kinds.has(kind));
}

/** Deterministic, bounded selection from the task's own image artifacts. */
export function selectTaskPreviewImages(artifacts: readonly TaskPreviewArtifact[]): TaskPreviewImageSelection {
  const paths = artifacts
    .filter((artifact) => artifact.mimeType?.toLowerCase().startsWith("image/") && Boolean(artifact.path))
    .map((artifact) => artifact.path)
    .slice(0, MAX_TASK_PREVIEW_COLLAGE_IMAGES);
  if (paths.length === 0) return { kind: "none", paths: [] };
  const firstPath = paths[0];
  if (paths.length === 1 && firstPath !== undefined) return { kind: "direct", paths: [firstPath] };
  return { kind: "collage", paths: paths as [string, ...string[]] };
}

/** Stable staleness input: source identity and exact bytes, never task activity timestamps. */
export function hashTaskPreviewContent(sourcePath: string, bytes: Uint8Array): string {
  return createHash("sha256").update(sourcePath).update("\0").update(bytes).digest("hex");
}

export function createCaptureSemaphore(maxConcurrent: number = MAX_CONCURRENT_TASK_PREVIEW_CAPTURES): {
  acquire: () => Promise<void>;
  release: () => void;
  active: () => number;
  waiting: () => number;
} {
  let active = 0;
  const queue: Array<() => void> = [];
  return {
    async acquire(): Promise<void> {
      if (active < maxConcurrent) {
        active += 1;
        return;
      }
      await new Promise<void>((resume) => queue.push(resume));
      active += 1;
    },
    release(): void {
      active = Math.max(0, active - 1);
      queue.shift()?.();
    },
    active: () => active,
    waiting: () => queue.length,
  };
}

const captureSemaphore = createCaptureSemaphore();

/**
 * Builds the only same-origin request handler used by private preview capture.
 * External requests fall back to the context egress guard; headers are never inspected
 * or forwarded, and durable reads receive only the already-sanitized path.
 */
export function createTaskPreviewRouteHandler(input: TaskPreviewRouteInput): (route: Route) => Promise<void> {
  return async (route: Route): Promise<void> => {
    const requestUrl = route.request().url();
    if (hasEncodedTraversalSegment(requestUrl)) {
      await route.abort("blockedbyclient");
      return;
    }
    let url: URL;
    try {
      url = new URL(requestUrl);
    } catch {
      await route.abort("blockedbyclient");
      return;
    }
    if (url.origin !== TASK_PREVIEW_ORIGIN) {
      await route.fallback();
      return;
    }

    let safePath: string;
    try {
      safePath = sanitizeRel(input.cwdPath, decodeURIComponent(url.pathname.slice(1)));
    } catch {
      await route.abort("blockedbyclient");
      return;
    }

    const virtual = input.virtualDocuments?.get(safePath);
    if (virtual) {
      await route.fulfill({ body: virtual.body, contentType: virtual.contentType ?? "text/html" });
      return;
    }

    if (!input.treeInFiles) {
      try {
        const target = await realPathInside(input.cwdPath, resolve(input.cwdPath, safePath));
        await route.fulfill({ body: await readFile(target), contentType: mimeFromPath(safePath) });
        return;
      } catch (error: unknown) {
        if (!isEnoent(error) || !input.readDurableFile) {
          await route.abort("failed");
          return;
        }
      }
    }

    const durable = await input.readDurableFile?.(safePath);
    if (!durable) {
      await route.abort("failed");
      return;
    }
    await route.fulfill({ body: durable.bytes, contentType: durable.mimeType ?? mimeFromPath(safePath) });
  };
}

/** Captures a 4:3 JPEG from the preferred artifact or a task-owned image cover. */
export async function captureTaskPreview(input: TaskPreviewCaptureInput): Promise<TaskPreviewCaptureResult> {
  const selection = selectTaskPreviewImages(input.artifacts ?? []);
  const useImageCover = !input.relPath && selection.kind !== "none";
  if (!input.relPath && !useImageCover)
    throw new TaskPreviewCaptureError("Task preview requires an artifact source", "NO_SOURCE");

  let sourcePath: string;
  if (useImageCover) sourcePath = selection.paths.join("|");
  else if (input.relPath) sourcePath = sanitizeRel(input.cwdPath, input.relPath);
  else throw new TaskPreviewCaptureError("Task preview requires an artifact source", "NO_SOURCE");
  const source = selection.kind === "collage" && useImageCover ? "collage" : "screenshot";
  const virtualDocuments = useImageCover
    ? new Map([
        [VIRTUAL_COVER_PATH, { body: buildTaskPreviewCoverHtml(input.cwdPath, selection), contentType: "text/html" }],
      ])
    : undefined;
  const initialPath = useImageCover ? VIRTUAL_COVER_PATH : sourcePath;

  await captureSemaphore.acquire();
  let context: BrowserContext | null = null;
  try {
    const browser = input.browser ?? (await getBrowser());
    const confined = await openConfinedContext(browser, { viewport: TASK_PREVIEW_VIEWPORT });
    context = confined.context;
    const page = await context.newPage();
    await page.route("**/*", createTaskPreviewRouteHandler({ ...input, virtualDocuments }));
    await page.goto(previewUrlForPath(initialPath), { waitUntil: "domcontentloaded", timeout: 30_000 });
    // Let script-loaded CSS/framework output settle without waiting forever on a
    // page-owned socket or analytics request.
    await page.waitForTimeout(400);
    const jpeg = Buffer.from(await page.screenshot({ type: "jpeg", quality: 80, fullPage: false }));
    await confined.guard.assertClean();
    assertTaskPreviewJpegSize(jpeg);
    const luminance = await runPageRealmCallWithDeadline({
      operation: LUMINANCE_SAMPLE_OPERATION,
      run: () => sampleJpegLuminance(page, jpeg),
      terminate: () => page.close({ runBeforeUnload: false }),
      deadlineMs: LUMINANCE_SAMPLE_DEADLINE_MS,
    });
    if (classifyLuminanceSamples(luminance) === "blank") return { status: "blank", source, sourcePath };
    return { status: "ready", jpeg, source, sourcePath };
  } finally {
    // A context that will not close means the renderer is wedged, and the shared
    // browser is the thing holding it. Bound the close and invalidate that
    // browser instead of leaving a poisoned instance for the next capture.
    if (context) {
      const closing = context;
      await cleanupPlaywrightContext({
        closeContext: () => closing.close(),
        invalidateBrowser: async () => {
          const browser = closing.browser();
          return browser ? sharedBrowser.invalidate(browser) : "completed";
        },
      });
    }
    captureSemaphore.release();
  }
}

function previewUrlForPath(relPath: string): string {
  return new URL(`/${relPath.split("/").map(encodeURIComponent).join("/")}`, TASK_PREVIEW_ORIGIN).toString();
}

function buildTaskPreviewCoverHtml(cwdPath: string, selection: TaskPreviewImageSelection): string {
  const paths = selection.paths.map((path) => sanitizeRel(cwdPath, path));
  const images = paths.map((path) => `<img src="${escapeHtml(previewUrlForPath(path))}" alt="" />`).join("");
  const layout = selection.kind === "collage" ? "collage" : "direct";
  return `<!doctype html><html><head><style>
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#101828}
    .cover{width:100%;height:100%;display:grid;gap:8px;padding:8px;box-sizing:border-box}
    .cover.collage{grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:1fr}
    .cover.direct{display:block;padding:0}.cover img{width:100%;height:100%;object-fit:cover;border-radius:8px;display:block}
    .cover.collage img:last-child:nth-child(odd){grid-column:span 2}
  </style></head><body><main class="cover ${layout}" data-image-count="${paths.length}">${images}</main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function isEnoent(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT",
  );
}

function hasEncodedTraversalSegment(requestUrl: string): boolean {
  // URL normalizes literal dot segments. Preserve a fail-closed check for their
  // percent-encoded form in the raw request string before URL parsing turns an
  // attack-looking request into a deceptively ordinary root-relative path.
  const rawPath = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+(?<path>\/[^?#]*)?/i.exec(requestUrl)?.groups?.path;
  return rawPath === undefined || /(?:^|\/)%(?:2e)(?:%2e)?(?:\/|$)/i.test(rawPath);
}

async function sampleJpegLuminance(
  page: Awaited<ReturnType<BrowserContext["newPage"]>>,
  jpeg: Buffer,
): Promise<number[]> {
  const dataUrl = `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  return page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement("canvas");
    const width = 12;
    const height = 9;
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return [];
    context.drawImage(image, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    const samples: number[] = [];
    for (let index = 0; index < pixels.length; index += 4) {
      samples.push(
        Math.round(
          0.2126 * (pixels[index] ?? 0) + 0.7152 * (pixels[index + 1] ?? 0) + 0.0722 * (pixels[index + 2] ?? 0),
        ),
      );
    }
    return samples;
  }, dataUrl);
}

// This module carried the only correct copy of the launch cache; it now holds
// the shared one so the three capture surfaces cannot drift apart again.
const sharedBrowser = createSharedHeadlessChromium();

/**
 * The luminance sample is a `page.evaluate` inside a renderer that just ran
 * artifact-controlled code, and it carries no Playwright timeout of its own. A
 * generated page that wedges the renderer would otherwise hold this worker and
 * the shared Chromium open with no bound anywhere.
 */
const LUMINANCE_SAMPLE_OPERATION = "task preview luminance sample";
const LUMINANCE_SAMPLE_DEADLINE_MS = 15_000;

async function getBrowser(): Promise<Browser> {
  return sharedBrowser.get();
}

/** Close the task-preview browser without taking ownership of worker exit. */
export async function closeTaskPreviewBrowser(budgetMs?: number): Promise<CleanupOutcome> {
  return sharedBrowser.close(budgetMs);
}
