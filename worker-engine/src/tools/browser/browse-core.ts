/**
 * Core `browse_url` logic — extracted from mcp-browser.ts so BOTH the in-process
 * MCP tool (host, non-sandbox) AND the host `/proxy/browse` broker (which serves
 * the in-sandbox thin client, see sandbox/proxy/browse.ts) share ONE
 * implementation. The microVM has deny-by-default egress, so an isolated agent
 * cannot `page.goto` an external URL directly; it POSTs to the broker, the host
 * fetches with full egress + the SSRF guards below, and ships the artifacts back.
 *
 * Behaviour-preserving move: the caller owns the chromium lifecycle (passes a
 * `Browser`) and its call bound; everything else (validate → goto → re-validate →
 * screenshot → extract → bot-block → save_dir artifacts) is verbatim from the
 * original handler.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { redactUrlSecrets, redactUrlSecretsInText } from "../../api/middleware/error-handler.ts";
import {
  extractCloneHtml as extractCloneHtmlShared,
  extractDesignTokens as extractDesignTokensShared,
  extractSectionManifest as extractSectionManifestShared,
  readMetaDescription,
} from "../../lib/url-import/dom-extractors.ts";
import { createLogger } from "../../shared/logger.js";
import {
  buildBrowseHtmlSnippet,
  detectBotBlock,
  SsrfGuardRejectionError,
  sanitizeHtml,
  validateResolvedUrl,
  validateUrl,
} from "../browser-utils.js";
import { gotoGuarded, openConfinedContext } from "./egress-guard.ts";
import { type CleanupOutcome, cleanupPlaywrightContext, runPageRealmCallWithDeadline } from "./page-realm-deadline.ts";

const log = createLogger("browse-core");

const SECTION_VIEWPORT_HEIGHT = 800;
const MAX_SECTION_SCREENSHOTS = 10;
/** Tall viewport for full-page section captures (sites with overflow:hidden break fullPage:true). */
const TALL_VIEWPORT_HEIGHT = 5000;
const PLAYWRIGHT_CLIP_BOUNDS_ERROR = "Clipped area is either empty or outside the resulting image";

export interface ScreenshotClip {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageBounds {
  width: number;
  height: number;
}

/** Intersect a requested screenshot clip with the page bounds measured immediately before capture. */
export function intersectScreenshotClip(requested: ScreenshotClip, bounds: PageBounds): ScreenshotClip | null {
  const values = [requested.x, requested.y, requested.width, requested.height, bounds.width, bounds.height];
  if (
    !values.every(Number.isFinite) ||
    requested.x < 0 ||
    requested.y < 0 ||
    requested.width <= 0 ||
    requested.height <= 0
  ) {
    return null;
  }
  if (bounds.width <= 0 || bounds.height <= 0 || requested.x >= bounds.width || requested.y >= bounds.height) {
    return null;
  }

  const width = Math.min(requested.width, bounds.width - requested.x);
  const height = Math.min(requested.height, bounds.height - requested.y);
  return width > 0 && height > 0 ? { ...requested, width, height } : null;
}

/**
 * Deadline for one live-bounds read.
 *
 * Sized against the bounded neighbours on this same path (`page.goto` 30s,
 * Playwright's 30s default for `screenshot`) so a measurement can never become
 * the longest unattributed wait in a browse. It reads four layout properties: a
 * page that is answering at all answers in milliseconds, so the budget is
 * generous rather than tight.
 */
export const BROWSE_PAGE_BOUNDS_DEADLINE_MS = 15_000;

/** Name a live-bounds read reports when it outlives its deadline. */
export const BROWSE_PAGE_BOUNDS_OPERATION = "browse page bounds measurement";

/**
 * Read live document bounds; dynamic pages may change these between consecutive
 * captures.
 *
 * Bounded for the same reason every other page-realm call on the capture path
 * is: `page.evaluate` carries no Playwright timeout, and the document being
 * measured is a third-party page the agent asked for. Section capture calls
 * this once up front and again per section, so an unbounded read here is up to
 * eleven chances for one wedged renderer to hold the whole browse open until
 * the turn's no-progress deadline kills it.
 */
export async function readCurrentPageBounds(page: Page): Promise<PageBounds> {
  return runPageRealmCallWithDeadline({
    operation: BROWSE_PAGE_BOUNDS_OPERATION,
    run: () =>
      page.evaluate(() => ({
        width: Math.max(
          document.body?.scrollWidth ?? 0,
          document.body?.offsetWidth ?? 0,
          document.documentElement.scrollWidth,
          document.documentElement.offsetWidth,
        ),
        height: Math.max(
          document.body?.scrollHeight ?? 0,
          document.body?.offsetHeight ?? 0,
          document.documentElement.scrollHeight,
          document.documentElement.offsetHeight,
        ),
      })),
    terminate: () => page.close({ runBeforeUnload: false }),
    deadlineMs: BROWSE_PAGE_BOUNDS_DEADLINE_MS,
  });
}

/** Match only Playwright's known race when layout changes after the live-bounds preflight. */
export function isPlaywrightClipBoundsRace(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const prefixedMessage = `page.screenshot: ${PLAYWRIGHT_CLIP_BOUNDS_ERROR}`;
  return (
    error.message === PLAYWRIGHT_CLIP_BOUNDS_ERROR ||
    error.message === prefixedMessage ||
    // Playwright decorates client errors with this exact call-log boundary.
    error.message.startsWith(`${prefixedMessage}\nCall log:\n`)
  );
}

export async function captureSectionScreenshots(
  page: Page,
  options: { domain: string; saveDir: string; viewportWidth: number },
  screenshotPaths: string[] = [],
): Promise<string[]> {
  const { domain, saveDir, viewportWidth } = options;
  const initialBounds = await readCurrentPageBounds(page);
  if (!Number.isFinite(initialBounds.height) || initialBounds.height <= 0) return [];

  const capturableHeight = Math.min(initialBounds.height, TALL_VIEWPORT_HEIGHT);
  const extendsBeyondViewport = initialBounds.height > capturableHeight;
  // A document-tail clip is intentional, but a viewport-tail clip would be a
  // silently truncated sliver. Tall pages therefore use complete sections only.
  const sectionCount = Math.min(
    extendsBeyondViewport
      ? Math.floor(capturableHeight / SECTION_VIEWPORT_HEIGHT)
      : Math.ceil(capturableHeight / SECTION_VIEWPORT_HEIGHT),
    MAX_SECTION_SCREENSHOTS,
  );
  if (extendsBeyondViewport) {
    console.info("[browse_url] Section screenshots limited to complete tall-viewport sections", {
      document_height: initialBounds.height,
      capturable_height: capturableHeight,
      captured_height: sectionCount * SECTION_VIEWPORT_HEIGHT,
    });
  }

  for (let i = 0; i < sectionCount; i++) {
    const y = i * SECTION_VIEWPORT_HEIGHT;
    const currentBounds = await readCurrentPageBounds(page);
    const clip = intersectScreenshotClip(
      { x: 0, y, width: viewportWidth, height: SECTION_VIEWPORT_HEIGHT },
      { ...currentBounds, height: Math.min(currentBounds.height, TALL_VIEWPORT_HEIGHT) },
    );
    if (!clip) {
      console.info("[browse_url] Section screenshot skipped outside current capturable bounds", {
        section: i + 1,
        requested_y: y,
        measured_bounds: currentBounds,
        captured_sections: screenshotPaths.length,
      });
      break;
    }

    let buf: Buffer;
    try {
      buf = await page.screenshot({ fullPage: false, type: "jpeg", quality: 80, clip });
    } catch (error) {
      if (!isPlaywrightClipBoundsRace(error)) throw error;
      console.info("[browse_url] Section screenshot skipped after late layout change", {
        section: i + 1,
        requested_y: y,
        measured_bounds: currentBounds,
        captured_sections: screenshotPaths.length,
      });
      break;
    }

    const filePath = join(saveDir, `${domain}-section-${i + 1}.jpg`);
    await writeFile(filePath, buf);
    screenshotPaths.push(filePath);
  }
  return screenshotPaths;
}

export interface BrowseUrlInput {
  url: string;
  viewport?: { width: number; height: number };
  /** When set, reference HTML + screenshots + clone-mode artifacts are written here. */
  saveDir?: string;
}

/** The MCP tool-call result shape (carries the index signature server.tool expects). */
export type BrowseToolResult = CallToolResult;

export type BrowseFailureSeverity = "warn" | "error";

export interface BrowseFailureClassification {
  severity: BrowseFailureSeverity;
  /** Short machine-readable cause, for log/metric grouping. */
  reason: string;
}

/**
 * Classify a `runBrowseUrl` failure so expected external-site failures (a
 * dead link, a slow site, a bot-block) log at warn instead of inflating the
 * error-severity feed next to real bugs. The policy this implements is the
 * backend error-severity rule.
 *
 * `SsrfGuardRejectionError` is checked FIRST, by `instanceof` rather than by
 * matching its message, and is always `error`: an agent reaching for
 * internal/private infrastructure is a security signal, never routine noise,
 * and must never be swallowed by a later message-pattern match. BOTH of
 * browse_url's SSRF guards produce that type — `validateUrl` /
 * `validateResolvedUrl` throw it directly, and an egress-guard abort is
 * converted by {@link gotoGuarded} — so neither can leak into a warn bucket.
 * Everything else defaults to `error` unless it positively matches one of the
 * known "expected" shapes below — never invert that default.
 */
export function classifyBrowseFailure(error: unknown): BrowseFailureClassification {
  if (error instanceof SsrfGuardRejectionError) {
    return { severity: "error", reason: "ssrf_guard_rejected" };
  }

  const message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;

  // DNS / host resolution failure — Node's own dns.lookup() (thrown from
  // validateUrl before Playwright ever navigates) surfaces a `code`; Chromium
  // navigation failures for the same root cause surface as net::ERR_*.
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ENODATA" ||
    /net::ERR_NAME_NOT_RESOLVED/i.test(message) ||
    /net::ERR_ADDRESS_UNREACHABLE/i.test(message)
  ) {
    return { severity: "warn", reason: "dns_resolution_failed" };
  }

  // Navigation / page timeout — Playwright's own TimeoutError, or a
  // connection that never completed within the OS/Chromium timeout.
  if (
    (error instanceof Error && error.name === "TimeoutError") ||
    /timeout\s+\d+\s*ms\s+exceeded/i.test(message) ||
    /net::ERR_(CONNECTION_TIMED_OUT|TIMED_OUT)/i.test(message)
  ) {
    return { severity: "warn", reason: "navigation_timeout" };
  }

  // Remote connection error — the remote site refused, reset, or otherwise
  // failed the connection. Deliberately an ALLOWLIST of the codes a reachable
  // agent request can legitimately hit, not a catch-all `net::ERR_` match:
  // Chromium uses that prefix for browser-side faults too (ERR_FAILED,
  // ERR_ABORTED, ERR_BLOCKED_BY_CLIENT, cache and policy errors), and
  // downgrading those would stop a genuine regression from ever raising a
  // Sentry issue. Anything outside this list falls through to `unclassified`
  // and keeps error severity — positive classification only.
  if (REMOTE_CONNECTION_ERROR_CODES.test(message)) {
    return { severity: "warn", reason: "remote_connection_error" };
  }

  return { severity: "error", reason: "unclassified" };
}

/**
 * Chromium network errors that mean "the remote site did not serve us", i.e. an
 * expected external failure. Kept explicit so a new Chromium error code is
 * treated as a real bug until someone deliberately adds it here.
 */
const REMOTE_CONNECTION_ERROR_CODES =
  /net::ERR_(CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_FAILED|SSL_PROTOCOL_ERROR|CERT_[A-Z_]+|EMPTY_RESPONSE|RESPONSE_HEADERS_TRUNCATED|SOCKET_NOT_CONNECTED|NETWORK_CHANGED|INTERNET_DISCONNECTED|TOO_MANY_REDIRECTS)\b/i;

/** Where inside a browse a failure happened — kept in the log line so Sentry groups them apart. */
type BrowseFailureStage = "browse" | "clone_extraction" | "section_screenshots";

const BROWSE_STAGE_LABEL: Record<BrowseFailureStage, string> = {
  browse: "browse failed",
  clone_extraction: "clone extraction failed (non-fatal)",
  section_screenshots: "section screenshots failed (non-fatal)",
};

/**
 * Report a browse failure on the sink its severity demands.
 *
 * THE TWO SINKS ARE DELIBERATELY DIFFERENT — do not "simplify" them into one:
 *
 * - `warn` (an expected external failure: DNS, timeout, refused connection,
 *   bot/WAF block) goes to the shared structured logger. `createLogger` never
 *   touches `console.*`, so Sentry's
 *   `captureConsoleIntegration({ levels: ["error", "warn"] })` never sees it
 *   and NO Sentry **Issue** is created; it lands in Sentry **Logs** via
 *   `emitSentryLog`. That is the entire point of this split: a dead link must
 *   not file a bug report. `console.warn` would NOT work here — the console
 *   integration captures warn too, so it would keep filing Issues.
 *
 * - `error` (anything unclassified, and EVERY SSRF-guard rejection from either
 *   guard) goes to `console.error` ON PURPOSE, so that same integration turns
 *   it into a real Sentry **Issue**. These are genuine signals a human must
 *   look at. Moving this branch onto the structured logger would silently
 *   delete the Issue stream for real browse bugs and for security rejections.
 *
 * `console.error` is the smallest mechanism that keeps Issues for the second
 * branch — no `beforeSend` hook, no new framework.
 */
function reportBrowseFailure(stage: BrowseFailureStage, url: string, error: unknown): void {
  const classification = classifyBrowseFailure(error);
  // `url` is whatever the user asked the agent to open, and both sinks below
  // reach Sentry (warn goes to Logs, console.error to Issues). Redact once,
  // here, so neither userinfo nor a signed-link token is disclosed to
  // monitoring on an ordinary bot-block or timeout.
  const safeUrl = redactUrlSecrets(url);
  const line = `[browse_url] ${BROWSE_STAGE_LABEL[stage]} for ${safeUrl}`;
  const fields = {
    url: safeUrl,
    stage,
    reason: classification.reason,
    // Not just `url`: a navigation error quotes the URL it failed on
    // ("net::ERR_NAME_NOT_RESOLVED at https://user:pass@host/"), and the stack
    // usually repeats it, so the credential rides in the exception text too.
    error: redactUrlSecretsInText(error instanceof Error ? error.message : String(error)),
    ...(error instanceof Error && error.stack ? { stack: redactUrlSecretsInText(error.stack) } : {}),
  };
  if (classification.severity === "warn") {
    log.warn(line, fields);
  } else {
    console.error(line, fields);
  }
}

/** Run a full browse_url against `browser`. Each caller owns its bound: the browser MCP server (`mcp-browser.ts`) its per-turn call budget, the host broker its per-session rate limit. */
export async function runBrowseUrl(
  input: BrowseUrlInput,
  browser: Browser,
  invalidateBrowser?: (browser: Browser) => Promise<CleanupOutcome>,
  /** Testable cleanup grace; production callers use the shared default. */
  cleanupDeadlineMs?: number,
): Promise<BrowseToolResult> {
  const { url, viewport, saveDir } = input;
  // A context that will not close means the renderer is wedged, and the browser
  // is what holds it. Callers that own a reusable browser pass their holder's
  // identity-aware invalidate so the next browse does not inherit a poisoned
  // instance. The broker lane launches one pinned browser per call and closes it
  // itself, so it has nothing to invalidate and passes nothing.
  const closeContextBounded = async (context: BrowserContext, label: string): Promise<void> => {
    const cleanup = await cleanupPlaywrightContext({
      closeContext: () => context.close(),
      invalidateBrowser: () => (invalidateBrowser ? invalidateBrowser(browser) : Promise.resolve("completed")),
      deadlineMs: cleanupDeadlineMs,
    });
    if (cleanup.context !== "completed") {
      log.warn("bounded browse context cleanup", {
        stage: label,
        context_cleanup: cleanup.context,
        browser_cleanup: cleanup.browser,
      });
    }
  };
  try {
    // Security: validate URL before navigation (https-only, deny private/reserved IPs after DNS).
    await validateUrl(url);

    const vp = viewport ?? { width: 1280, height: 800 };
    const { context, guard: egressGuard } = await openConfinedContext(browser, { viewport: vp });

    try {
      const page = await context.newPage();
      // gotoGuarded, not page.goto: a navigation the egress guard aborts must
      // reach the catch as SsrfGuardRejectionError, not as an anonymous
      // net::ERR_BLOCKED_BY_CLIENT that message matching would call routine.
      const navResponse = await gotoGuarded(page, url, { waitUntil: "domcontentloaded", timeout: 30_000 }, egressGuard);
      // Give JS frameworks time to render after DOMContentLoaded.
      await page.waitForTimeout(3_000);

      // Security: re-validate resolved URL after load (catch redirects to internal IPs).
      await validateResolvedUrl(page.url());

      const viewportBuffer = await page.screenshot({ fullPage: false, type: "jpeg", quality: 60 });
      const screenshot_base64 = viewportBuffer.toString("base64");

      const title = await page.title();
      const meta_description = await readMetaDescription(page);

      const rawHtml = await page.content();
      const fullHtml = sanitizeHtml(rawHtml);
      const { html_snippet, html_truncated } = buildBrowseHtmlSnippet(fullHtml, Boolean(saveDir));

      const blockCheck = detectBotBlock({ title, html: rawHtml, statusCode: navResponse?.status() ?? null });
      if (blockCheck.blocked) {
        // The block result carries the page title, so it is page output too:
        // seal and check before returning it.
        await egressGuard.assertClean();
        // Expected external failure (WAF/bot challenge, not a bug on our side) — warn, not error.
        const safeUrl = redactUrlSecrets(url);
        log.warn(`[browse_url] blocked by bot-detection for ${safeUrl}`, {
          url: safeUrl,
          reason: "bot_block",
          block_reason: blockCheck.reason,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  blocked: true,
                  block_reason: blockCheck.reason,
                  url,
                  title,
                  status: navResponse?.status() ?? null,
                  suggestion: `URL was blocked by ${blockCheck.reason}; reference artifacts were NOT saved to disk. Fall back to web_search / WebFetch for design references for ${new URL(url).hostname}, or ask the user to attach a different reference URL.`,
                },
                null,
                2,
              ),
            },
          ],
          isError: true,
        };
      }

      // Clone extraction still runs in the page (it fetches stylesheets), so it
      // happens before the seal and its results are held in memory.
      let extraction:
        | { ok: true; designTokens: unknown; sectionManifest: unknown; cloneHtml: string }
        | { ok: false; error: unknown }
        | null = null;
      if (saveDir) {
        try {
          const designTokens = await extractDesignTokensShared(page);
          const sectionManifest = await extractSectionManifestShared(page);
          const cloneHtml = sanitizeHtml(await extractCloneHtmlShared(page));
          extraction = { ok: true, designTokens, sectionManifest, cloneHtml };
        } catch (err) {
          // Same external boundary, same expected failures (the extractors run
          // against the remote page) — classify instead of filing every one.
          reportBrowseFailure("clone_extraction", url, err);
          extraction = { ok: false, error: err };
        }
      }

      // Seal the context: a redirect hop or rebound DNS answer that reached an
      // internal address taints everything rendered so far, so nothing is
      // returned or saved.
      await egressGuard.assertClean();

      let savedFiles:
        | {
            screenshots: string[];
            html: string;
            clone_html?: string;
            design_tokens?: string;
            section_manifest?: string;
          }
        | undefined;
      if (saveDir) {
        const domain = new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "_");
        await mkdir(saveDir, { recursive: true });

        const htmlPath = join(saveDir, `${domain}-reference.html`);
        await writeFile(htmlPath, fullHtml, "utf-8");

        let cloneHtmlPath: string | undefined;
        let designTokensPath: string | undefined;
        let sectionManifestPath: string | undefined;
        if (extraction?.ok) {
          designTokensPath = join(saveDir, `${domain}-design-tokens.json`);
          await writeFile(designTokensPath, JSON.stringify(extraction.designTokens, null, 2), "utf-8");
          sectionManifestPath = join(saveDir, `${domain}-section-manifest.json`);
          await writeFile(sectionManifestPath, JSON.stringify(extraction.sectionManifest, null, 2), "utf-8");
          cloneHtmlPath = join(saveDir, `${domain}-clone.html`);
          await writeFile(cloneHtmlPath, extraction.cloneHtml, "utf-8");
        } else if (extraction) {
          const err = extraction.error;
          const errMsg = err instanceof Error ? `${err.message}\n${err.stack}` : String(err);
          await writeFile(join(saveDir, `${domain}-clone-error.txt`), errMsg, "utf-8").catch(() => {});
        }

        const { context: tallContext, guard: tallEgressGuard } = await openConfinedContext(browser, {
          viewport: { width: vp.width, height: TALL_VIEWPORT_HEIGHT },
        });
        const screenshotPaths: string[] = [];
        try {
          const tallPage = await tallContext.newPage();
          await gotoGuarded(tallPage, url, { waitUntil: "domcontentloaded", timeout: 30_000 }, tallEgressGuard);
          await tallPage.waitForTimeout(3_000);
          await captureSectionScreenshots(
            tallPage,
            {
              domain,
              saveDir,
              viewportWidth: vp.width,
            },
            screenshotPaths,
          );
          await tallEgressGuard.assertClean();
        } catch (screenshotErr) {
          if (screenshotErr instanceof SsrfGuardRejectionError) {
            // The sections already on disk may show an internal response.
            await Promise.all(screenshotPaths.map((path) => rm(path, { force: true })));
            screenshotPaths.length = 0;
          }
          // This block wraps a second navigation to the SAME external URL, so it
          // produces the same DNS / timeout / bot-block failures as the main one.
          reportBrowseFailure("section_screenshots", url, screenshotErr);
        } finally {
          await closeContextBounded(tallContext, "section_screenshots");
        }

        savedFiles = {
          screenshots: screenshotPaths,
          html: htmlPath,
          ...(cloneHtmlPath ? { clone_html: cloneHtmlPath } : {}),
          ...(designTokensPath ? { design_tokens: designTokensPath } : {}),
          ...(sectionManifestPath ? { section_manifest: sectionManifestPath } : {}),
        };
      }

      return {
        content: [
          { type: "image" as const, data: screenshot_base64, mimeType: "image/jpeg" as const },
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                title,
                meta_description: meta_description ?? "",
                html_snippet,
                ...(html_truncated ? { html_truncated: true } : {}),
                ...(savedFiles ? { saved_files: savedFiles } : {}),
                ...(html_truncated && savedFiles
                  ? {
                      html_note: `html_snippet is a truncated head excerpt; the full sanitized HTML is saved at ${savedFiles.html} — Read that file when you need the complete source.`,
                    }
                  : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
    } finally {
      await closeContextBounded(context, "browse_url");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    reportBrowseFailure("browse", url, error);
    // Tool result to the agent is unchanged regardless of severity classification —
    // only the observability signal changes here.
    return { content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }], isError: true };
  }
}
