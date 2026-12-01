/**
 * Page Screenshot Tool.
 * Takes a viewport-only screenshot of a URL's hero section and saves it as a JPEG file.
 * Reuses a shared browser instance across calls; the HTTP server shutdown
 * owner closes it before the worker process exits.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Browser, BrowserContext } from "playwright-core";
import { createLogger } from "@/shared/logger.js";
import { createArtifactDiskServer } from "./browser/artifact-disk-server.ts";
import {
  type AllowedInternalServer,
  gotoGuarded,
  openConfinedContext,
  type ServedInternalResponse,
} from "./browser/egress-guard.ts";
import { type CleanupOutcome, cleanupPlaywrightContext } from "./browser/page-realm-deadline.ts";
import { SsrfGuardRejectionError } from "./browser-utils.ts";
import { createSharedHeadlessChromium } from "./playwright-launch.ts";

const log = createLogger("page-screenshot");

const PAGE_LOAD_TIMEOUT_MS = 30_000;
/** Hop-by-hop or body-encoding headers that no longer describe the bytes once `fetch` has decoded them. */
const REFULFILL_DROPPED_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

/**
 * Largest single file a capture reads for its page. A screenshot needs the
 * page, its styles, fonts and images — not a 100 MB video beside it, which the
 * worker would otherwise hold in memory (and hand to Chromium) whole.
 */
export const SERVED_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** Largest total a capture reads across all its files, so many mid-size files cannot add up either. */
export const SERVED_CAPTURE_MAX_BYTES = 64 * 1024 * 1024;

export interface ServedFileLimits {
  readonly fileBytes: number;
  readonly captureBytes: number;
}

const DEFAULT_SERVED_FILE_LIMITS: ServedFileLimits = {
  fileBytes: SERVED_FILE_MAX_BYTES,
  captureBytes: SERVED_CAPTURE_MAX_BYTES,
};

/**
 * Reads the files of one page being captured, from the worker. Studio answers
 * Chromium's own navigation (always `Sec-Fetch-Dest: document`) with the share
 * page, so the capture reads each file the way an in-app preview does — a
 * plain, credential-less request to Studio's own file route, whose
 * public-visibility and traversal checks still decide — and the egress guard
 * hands Chromium these exact bytes and headers, the sandbox CSP included. The
 * guard calls it only for GET/HEAD inside the capture's `allowedInternalPrefix`.
 *
 * A GET first asks for one byte (`Range: bytes=0-0`). The session- and
 * project-file routes answer a `206` whose `Content-Range` names the file's
 * full size, so a file over `fileBytes` is refused after reading that single
 * byte; only a file within the cap is then read whole. A route that ignores
 * the range (the artifacts route serves `Bun.file` whole) answers the probe
 * with the file itself; past a cap its remaining bytes are read and dropped,
 * so memory stays bounded. A read that would take the capture past
 * `captureBytes` is refused the same way. The guard then aborts that one
 * request and the page renders without it. One reader per capture attempt, so
 * the total is per page.
 *
 * No response is abandoned half-read: aborting or cancelling a large
 * self-served response mid-body in this process was followed by other
 * Chromium connections in the same process failing (the browser egress e2e
 * lane in CI). The only abort left is the whole-request timeout.
 */
export function createServedFileReader(limits: ServedFileLimits = DEFAULT_SERVED_FILE_LIMITS): AllowedInternalServer {
  let captureBytes = 0;
  // A media element re-requests a file it failed to load; once a file is over
  // the cap, or the page's budget is spent, answer at once without reading again.
  const oversized = new Set<string>();
  const refuse = (url: string, reason: string): Error => {
    oversized.add(url);
    log.warn("capture skipped an oversized file", { url, reason, limits });
    return new Error(`capture file over its size limit (${reason})`);
  };
  const request = (url: string, method: string, headers?: Record<string, string>) =>
    fetch(url, { method, headers, redirect: "manual", signal: AbortSignal.timeout(PAGE_LOAD_TIMEOUT_MS) });

  const readCapped = async (url: string, response: Response): Promise<ServedInternalResponse> => {
    const declared = Number(response.headers.get("content-length"));
    if (declared > limits.fileBytes) {
      await drain(response.body);
      throw refuse(url, "declared length");
    }
    const chunks: Uint8Array[] = [];
    let fileBytes = 0;
    let over: string | null = null;
    const reader = response.body?.getReader();
    for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
      // Past a cap, keep reading to the end but hold nothing (see the note above).
      if (over) continue;
      fileBytes += next.value.byteLength;
      captureBytes += next.value.byteLength;
      if (fileBytes > limits.fileBytes) over = "file bytes";
      else if (captureBytes > limits.captureBytes) over = "capture bytes";
      else chunks.push(next.value);
    }
    if (over) {
      chunks.length = 0;
      throw refuse(url, over);
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (!REFULFILL_DROPPED_HEADERS.has(name)) headers[name] = value;
    });
    return { status: response.status, headers, body: Buffer.concat(chunks) };
  };

  return async (url, method) => {
    if (oversized.has(url)) throw new Error("capture file over its size limit (already refused)");
    if (captureBytes >= limits.captureBytes) throw new Error("capture file over its size limit (capture budget spent)");
    if (method !== "GET") return readCapped(url, await request(url, method));

    const probe = await request(url, method, { Range: SIZE_PROBE_RANGE });
    if (probe.status !== PARTIAL_CONTENT_STATUS && probe.status !== RANGE_NOT_SATISFIABLE_STATUS) {
      // The server ignored the range: this is the file itself.
      return readCapped(url, probe);
    }
    // A one-byte range (or the 416 an empty file answers with): read it to the end.
    await drain(probe.body);
    const total = contentRangeTotal(probe.headers.get("content-range"));
    if (total !== null && total > limits.fileBytes) throw refuse(url, "declared length");
    return readCapped(url, await request(url, method));
  };
}

async function drain(body: ReadableStream<Uint8Array> | null): Promise<void> {
  const reader = body?.getReader();
  for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
    // Discarded: only reaching the end matters.
  }
}

/** One byte: enough for the server to state the file's full size in `Content-Range`. */
const SIZE_PROBE_RANGE = "bytes=0-0";
const PARTIAL_CONTENT_STATUS = 206;
const RANGE_NOT_SATISFIABLE_STATUS = 416;

/** The complete length from a `Content-Range` header (`bytes a-b/total`, or the unsatisfied form), or `null` when absent or unknown. */
export function contentRangeTotal(value: string | null): number | null {
  const match = value?.match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

const sharedBrowser = createSharedHeadlessChromium();

async function getBrowser(): Promise<Browser> {
  return sharedBrowser.get();
}

/** Close the route-owned browser without taking ownership of worker exit. */
export async function closePageScreenshotBrowser(budgetMs?: number): Promise<CleanupOutcome> {
  return sharedBrowser.close(budgetMs);
}

/**
 * An `/artifacts/` prefix is read from disk: the artifact route admits no worker
 * request, so the credential-less HTTP reader must never be its default.
 */
function defaultInternalReader(allowedInternalPrefix: string): AllowedInternalServer {
  return new URL(allowedInternalPrefix).pathname.startsWith("/artifacts/")
    ? createArtifactDiskServer()
    : createServedFileReader();
}

export interface PageScreenshotOptions {
  /**
   * The internal URL prefix this capture renders (its own artifact route, e.g.
   * `http://localhost:3000/agent/sessions/<id>/files/`). It is the only
   * internal destination the page may load; everything else internal is blocked.
   */
  allowedInternalPrefix: string;
  /** Maximum retry attempts (default: 2). */
  maxRetries?: number;
  viewport?: { width: number; height: number };
  /**
   * Reads the files under `allowedInternalPrefix`. Defaults to the credential-less
   * HTTP reader (session files); an artifact route capture passes the disk reader.
   */
  serveAllowedInternal?: AllowedInternalServer;
}

/**
 * Capture a viewport-only screenshot of the given URL and save it as a JPEG file.
 * Includes retry logic with exponential backoff for reliability.
 *
 * The page is user-generated HTML, so it runs in a confined context. A capture
 * that reached any internal address outside `allowedInternalPrefix` is
 * discarded and never written.
 *
 * @returns `true` on success, `false` on any error.
 */
export async function capturePageScreenshot(
  url: string,
  outputPath: string,
  options: PageScreenshotOptions,
): Promise<boolean> {
  const {
    allowedInternalPrefix,
    maxRetries = 2,
    viewport = { width: 1280, height: 720 },
    serveAllowedInternal,
  } = options;
  // Validate URL before attempting screenshot
  if (!url?.startsWith("http")) {
    log.error("invalid screenshot URL", { url, outputPath });
    return false;
  }

  // Check if artifact file exists (for local URLs)
  if (url.includes("localhost")) {
    const artifactMatch = url.match(/artifacts\/([^/]+\/)?index\.html$/);
    if (artifactMatch) {
      const artifactPath = url.split("/artifacts/").pop();
      if (artifactPath && !existsSync(artifactPath)) {
        log.error("artifact file not found", { url, outputPath });
        return false;
      }
    }
  }

  let lastError: string = "Unknown error";

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    try {
      browser = await getBrowser();
      const confined = await openConfinedContext(
        browser,
        { viewport },
        {
          allowedInternalPrefixes: [allowedInternalPrefix],
          serveAllowedInternal: serveAllowedInternal ?? defaultInternalReader(allowedInternalPrefix),
        },
      );
      context = confined.context;

      const page = await context.newPage();

      // networkidle waits for all resources, with a reasonable timeout.
      await gotoGuarded(page, url, { waitUntil: "networkidle", timeout: PAGE_LOAD_TIMEOUT_MS }, confined.guard);

      // Wait for hero animations to finish rendering (reduced from 5s)
      await page.waitForTimeout(2_000);

      const jpeg = await page.screenshot({ type: "jpeg", quality: 80 });
      await confined.guard.assertClean();

      // Ensure the output directory exists
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, jpeg);

      log.info("screenshot saved", { url, outputPath, attempt });
      return true;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (error instanceof SsrfGuardRejectionError) {
        // The page itself reaches for internal addresses; a retry renders the same page.
        log.error("screenshot discarded by browser egress guard", { url, outputPath, error: lastError });
        return false;
      }
      log.warn("screenshot attempt failed", { url, outputPath, attempt, error: lastError });

      // Exponential backoff before retry
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1000));
      }
    } finally {
      if (context) {
        const contextToClose = context;
        const cleanup = await cleanupPlaywrightContext({
          closeContext: () => contextToClose.close(),
          invalidateBrowser: () => (browser ? sharedBrowser.invalidate(browser) : Promise.resolve("completed")),
        });
        if (cleanup.context !== "completed") {
          log.warn("bounded screenshot browser cleanup", {
            contextCleanup: cleanup.context,
            browserCleanup: cleanup.browser,
            attempt,
          });
        }
      }
    }
  }

  log.error("screenshot failed after retries", { url, outputPath, error: lastError });
  return false;
}
