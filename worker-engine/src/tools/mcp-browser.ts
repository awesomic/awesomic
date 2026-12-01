/**
 * MCP Browser Tool Server.
 * Provides agents with Playwright-based browser capabilities for
 * screenshotting URLs and local HTML files.
 *
 * Tools:
 * - browse_url: navigate to a URL, capture screenshot and extract HTML
 * - screenshot_page: screenshot a local HTML file
 *
 * Run: bun run src/tools/mcp-browser.ts
 */

import { basename, dirname } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Browser, Page } from "playwright-core";
import { z } from "zod/v4";
import { createStudioMcpServer } from "../agent/capabilities/tool-argument-guide.ts";
import { browseBrokerErrorResult, browseViaBroker, resolveBrowseTransport } from "./browser/browse-broker-client.ts";
import { runBrowseUrl } from "./browser/browse-core.ts";
import {
  lazyLoadScrollPlan,
  runLazyLoadScrollWithDeadline,
  scrollPageForLazyLoad,
} from "./browser/lazy-load-scroll.ts";
import {
  cleanupPlaywrightContext,
  PageRealmDeadlineError,
  runPageRealmCallWithDeadline,
} from "./browser/page-realm-deadline.ts";
import { partialCaptureNote } from "./browser/screenshot-page-partial.ts";
import {
  buildLandingQualityReceipt,
  landingPagePathSchema,
  landingRuntimeDependenciesFromRequests,
  qualityWorkspaceRoot,
} from "./landing-quality-receipt.ts";
import { serveLandingDirectory } from "./landing-runtime-server.ts";
import { mcpToolErrorPayload } from "./mcp-tool-error.ts";
import { createSharedHeadlessChromium, SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS } from "./playwright-launch.ts";
import { resolveWorkspacePath } from "./workspace-path.ts";

const server = createStudioMcpServer({
  name: "awesomic-browser",
  version: "1.0.0",
});

/**
 * Deadline for measuring the page height before the screenshot clip is chosen.
 *
 * Sized against the bounded neighbours on the same path (`page.goto` 15s,
 * Playwright's 30s default for `waitForLoadState` and `screenshot`) so this
 * measurement can never become the longest unattributed wait in a capture. It
 * reads two layout properties: a page that is answering at all answers in
 * milliseconds, so the budget is generous rather than tight.
 */
const PAGE_HEIGHT_MEASUREMENT_DEADLINE_MS = 15_000;

/** Name the page-height measurement reports when it outlives its deadline. */
const PAGE_HEIGHT_MEASUREMENT_OPERATION = "page height measurement";

/**
 * How many `browse_url` calls one provider turn may make.
 *
 * This server is a stdio child of the provider CLI run (`claude -p`, `codex exec`,
 * `cursor-agent -p`, `opencode run`, or the host SDK query), so it lives for one
 * provider run (one turn; a retry relaunch inside a turn starts a fresh count) and
 * the turn's Claude sub-agents share it. Every call counts, failed ones included.
 * What it protects: each brokered call launches a fresh Chromium on the host
 * (`sandbox/proxy/browse.ts`), and the broker's own bound is the shared per-session
 * proxy rate limit (`DEFAULT_PROXY_RATE_LIMIT`), which counts requests, not browser
 * launches. This budget bounds how many pages one turn can open, so a stuck agent
 * re-opening pages is stopped here; it does not bound how many browsers run at once
 * on the host. The size covers a research turn with sub-agent fan-out (a real turn
 * needed 19 pages and was cut off at the old limit of 10).
 */
const BROWSE_URL_CALLS_PER_TURN = 50;
const MAX_SCREENSHOT_HEIGHT = 5000;
let browseUrlCalls = 0;
// Centralised in `playwright-launch.ts` — same channel/executablePath selection
// across every worker launch site (so dev never spawns full Chrome), and one
// Chromium per server even when the provider fires several capture tools at
// once. This server answers tool calls concurrently, so the shared holder is
// what keeps a batch of calls from leaving orphan browsers behind it.
const sharedBrowser = createSharedHeadlessChromium();

async function getBrowser(): Promise<Browser> {
  return sharedBrowser.get();
}

let shutdownInFlight: Promise<void> | null = null;

/** One bounded, idempotent owner for signal, transport-close, and stdin-EOF shutdown. */
function requestShutdown(exitCode: number): Promise<void> {
  if (shutdownInFlight) return shutdownInFlight;
  shutdownInFlight = (async () => {
    const forcedExit = setTimeout(() => process.exit(1), SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS + 1_000);
    const cleanup = await sharedBrowser.close();
    if (cleanup !== "completed") process.exit(1);
    clearTimeout(forcedExit);
    process.exit(exitCode);
  })();
  return shutdownInFlight;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void requestShutdown(0);
  });
}

// Tool: browse_url
server.tool(
  "browse_url",
  "Open a public HTTPS web page and return a viewport screenshot, its title, meta description, and a sanitized HTML snippet. With save_dir the full sanitized HTML and section screenshots are saved and html_snippet shrinks to a head excerpt; Read the saved *-reference.html for the full source. " +
    "Keywords: open website, visit URL, read a page, competitor research, reference design, check live site, scrape. " +
    `One call per reference page, at most ${BROWSE_URL_CALLS_PER_TURN} per turn; not a raw asset downloader. For a local HTML file use screenshot_page.`,
  {
    url: z.string().describe("Public HTTPS URL to open, e.g. https://example.com/pricing"),
    viewport: z
      .object({
        width: z.number().describe("Viewport width in pixels"),
        height: z.number().describe("Viewport height in pixels"),
      })
      .optional()
      .describe("Optional viewport size (default 1280x800)"),
    save_dir: z
      .string()
      .optional()
      .describe(
        "Optional directory path to save the page to disk. " +
          "Saves {domain}-reference.html and {domain}-section-N.jpg screenshots, plus {domain}-design-tokens.json, " +
          "{domain}-section-manifest.json and {domain}-clone.html when extraction succeeds. " +
          "Directory is created if it doesn't exist.",
      ),
  },
  async ({ url, viewport, save_dir }) => {
    browseUrlCalls++;
    if (browseUrlCalls > BROWSE_URL_CALLS_PER_TURN) {
      return browseBrokerErrorResult(
        `BROWSE_URL_TURN_BUDGET_USED: this turn already made ${BROWSE_URL_CALLS_PER_TURN} browse_url calls (successful or not), ` +
          "so further calls this turn will fail; do not retry. Work from the pages that opened successfully and any saved " +
          "*-reference.html files. For the remaining URLs, use other read-only context and report them as not " +
          "verified by Studio Browser, or list them so they can be opened next turn (the budget resets every turn).",
      );
    }
    // Prefer the host /proxy/browse broker when credentials are present (host-side
    // SSRF guards stay in force). With full public sandbox egress, missing broker
    // config falls through to direct Playwright against the baked Chromium.
    const transport = resolveBrowseTransport({
      brokerUrl: process.env.BROWSE_BROKER_URL,
      brokerToken: process.env.BROWSE_BROKER_TOKEN ?? process.env.SOMIC_PROXY_TOKEN,
    });
    if (transport.kind === "configuration_error") {
      return browseBrokerErrorResult(transport.message);
    }
    if (transport.kind === "broker") {
      return browseViaBroker({ url, viewport, saveDir: save_dir }, transport.brokerUrl, transport.brokerToken, {
        sessionId: process.env.SOMIC_SESSION_ID,
      });
    }
    // Pass the holder's identity-aware invalidate: a browse whose context will
    // not close leaves a poisoned Chromium that the next capture would reuse.
    return runBrowseUrl({ url, viewport, saveDir: save_dir }, await getBrowser(), (browser) =>
      sharedBrowser.invalidate(browser),
    );
  },
);

/**
 * Scroll for lazy content, settle, then take the full-page (height-capped)
 * screenshot. Every page-realm step is bounded; a failure here is mapped by the
 * caller.
 */
async function captureFullPage(page: Page, vp: { width: number; height: number }): Promise<Buffer> {
  // Force all lazy-loaded images to load by scrolling to the bottom.
  // Without this, loading="lazy" images below the viewport stay as placeholders.
  // The pass is bounded twice, because one bound is not enough:
  //   - `lazyLoadScrollPlan` gives a cooperative page a step cap and a
  //     wall-clock budget. A page that grows while it is scrolled keeps
  //     pushing `document.body.scrollHeight` ahead of the cursor, and a page
  //     with slow frames makes every step cost far more than its delay.
  //   - `runLazyLoadScrollWithDeadline` enforces a wall clock the page
  //     cannot reach. The pass is artifact-controlled JavaScript: a scroll
  //     handler that blocks synchronously, or a replaced `setTimeout`, means
  //     the in-page bounds are never checked and `page.evaluate` — which
  //     carries no Playwright timeout — never settles. On expiry the page is
  //     terminated and the caller falls back to the first screen.
  await runLazyLoadScrollWithDeadline(
    () => page.evaluate(scrollPageForLazyLoad, lazyLoadScrollPlan()),
    () => page.close({ runBeforeUnload: false }),
  );
  // Wait for lazy images to finish loading
  await page.waitForTimeout(1000);
  await page.waitForLoadState("networkidle");

  // Cap the screenshot height to avoid exceeding the Anthropic API's image
  // dimension limits (max 8192px per side). Long landing pages can exceed this.
  // Use clip to capture at most ~5000px of the page height.
  // Bounded for the same reason the scroll pass above is: this is the
  // last `page.evaluate` on the capture path and it carries no Playwright
  // timeout. The scroll pass reads `document.body.scrollHeight` only, so a
  // page that keeps yielding through the scroll and then stops — or that
  // wedges only on `document.documentElement` — reaches this call with no
  // bound left anywhere. Measured on the real MCP server, that turned a
  // 2-second capture into one that had not answered after 90 seconds.
  const pageHeight = await runPageRealmCallWithDeadline({
    operation: PAGE_HEIGHT_MEASUREMENT_OPERATION,
    run: () => page.evaluate(() => Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)),
    terminate: () => page.close({ runBeforeUnload: false }),
    deadlineMs: PAGE_HEIGHT_MEASUREMENT_DEADLINE_MS,
  });
  const maxHeight = MAX_SCREENSHOT_HEIGHT;
  const screenshotBuffer =
    pageHeight > maxHeight
      ? await page.screenshot({
          fullPage: false,
          type: "jpeg",
          quality: 60,
          clip: { x: 0, y: 0, width: vp.width, height: maxHeight },
        })
      : await page.screenshot({
          fullPage: true,
          type: "jpeg",
          quality: 60,
        });
  return screenshotBuffer;
}

// Tool: screenshot_page
server.tool(
  "screenshot_page",
  "Screenshot a local HTML file from your task workspace, served over local HTTP so relative images and CSS load, and return the image with a landing quality receipt. Long pages are captured up to 5000 px tall. " +
    "Keywords: how does it look, visual check, preview my page, render, see the design, check layout, QA. " +
    "Use it after writing or editing a page to check it visually before telling the user it is done.",
  {
    file_path: landingPagePathSchema("to see a web address, use browse_url").describe(
      'Path to the local HTML file to screenshot. Relative paths resolve against your task workspace (e.g. "index.html"); an absolute path must stay inside it. A web address goes to browse_url instead.',
    ),
    viewport: z
      .object({
        width: z.number().describe("Viewport width in pixels"),
        height: z.number().describe("Viewport height in pixels"),
      })
      .optional()
      .describe("Optional viewport size (default 1280x800)"),
  },
  async ({ file_path, viewport }) => {
    try {
      const resolvedPath = await resolveWorkspacePath(file_path);
      const vp = viewport ?? { width: 1280, height: 800 };
      const b = await getBrowser();
      const context = await b.newContext({ viewport: vp });
      let landingServer: Awaited<ReturnType<typeof serveLandingDirectory>> | undefined;

      try {
        // Serve the HTML directory over HTTP so relative assets (images) load correctly.
        // file:// protocol blocks relative resource loading in Chromium's security model.
        const htmlDir = dirname(resolvedPath);
        const htmlFile = basename(resolvedPath);
        landingServer = await serveLandingDirectory(htmlDir);
        const { port, requests } = landingServer;
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${port}/${htmlFile}`, {
          waitUntil: "networkidle",
          timeout: 15_000,
        });

        // The first screen as it rendered on load, taken before anything that
        // can wedge the page. It is returned only when the full capture below
        // cannot finish (see `partialCaptureNote`): once the renderer is wedged
        // nothing can be read from it any more.
        const firstScreen = await page.screenshot({ fullPage: false, type: "jpeg", quality: 60 });
        let capture: { buffer: Buffer; note: string | null };
        try {
          capture = { buffer: await captureFullPage(page, vp), note: null };
        } catch (error) {
          const note = partialCaptureNote(error);
          if (note === null) throw error;
          console.error("[screenshot_page] partial capture", {
            reason: error instanceof PageRealmDeadlineError ? error.operation : "playwright_timeout",
          });
          capture = { buffer: firstScreen, note };
        }
        const screenshot_base64 = capture.buffer.toString("base64");
        const workspaceRoot = qualityWorkspaceRoot(resolvedPath);
        const landing_quality_receipt = await buildLandingQualityReceipt({
          workspaceRoot,
          filePath: resolvedPath,
          runtimeDependencies: landingRuntimeDependenciesFromRequests({
            workspaceRoot,
            filePath: resolvedPath,
            requests,
          }),
        });

        return {
          content: [
            {
              type: "image" as const,
              data: screenshot_base64,
              mimeType: "image/jpeg" as const,
            },
            {
              type: "text" as const,
              text: JSON.stringify(
                capture.note === null
                  ? { landing_quality_receipt }
                  : { landing_quality_receipt, capture_note: capture.note },
              ),
            },
          ],
        };
      } finally {
        // Stop accepting asset requests before any Playwright cleanup can
        // stall. `close()` removes the listener synchronously; existing local
        // requests may finish while the bounded cleanup below runs.
        landingServer?.server.close();
        landingServer?.server.closeAllConnections();
        const cleanup = await cleanupPlaywrightContext({
          closeContext: () => context.close(),
          invalidateBrowser: () => sharedBrowser.invalidate(b),
        });
        if (cleanup.context !== "completed") {
          console.error("[screenshot_page] bounded browser cleanup", {
            context_cleanup: cleanup.context,
            browser_cleanup: cleanup.browser,
          });
        }
      }
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(mcpToolErrorPayload(error, "Unknown error")),
          },
        ],
        isError: true,
      };
    }
  },
);

// Start the server with stdio transport
async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const protocolClose = transport.onclose;
  transport.onclose = () => {
    protocolClose?.();
    void requestShutdown(0);
  };
  // The SDK's stdio transport does not close itself when stdin reaches EOF.
  // Own that boundary explicitly; requestShutdown does not call transport.close,
  // so the onclose hook cannot recurse.
  process.stdin.once("end", () => {
    void requestShutdown(0);
  });
  console.error("MCP Browser server started on stdio");
}

main().catch((error: unknown) => {
  console.error("Failed to start MCP Browser server:", error);
  process.exit(1);
});
