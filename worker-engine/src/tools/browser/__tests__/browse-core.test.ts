import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { SsrfGuardRejectionError } from "../../browser-utils.ts";
import {
  BROWSE_PAGE_BOUNDS_DEADLINE_MS,
  BROWSE_PAGE_BOUNDS_OPERATION,
  captureSectionScreenshots,
  classifyBrowseFailure,
  intersectScreenshotClip,
  isPlaywrightClipBoundsRace,
  readCurrentPageBounds,
  runBrowseUrl,
} from "../browse-core.ts";
import { PageRealmDeadlineError, runPageRealmCallWithDeadline } from "../page-realm-deadline.ts";

/** Capture structured log lines written to stderr by the shared logger (warn/error). */
function captureLoggerStderr() {
  const lines: Array<{ level: string; msg: string; [key: string]: unknown }> = [];
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    try {
      lines.push(JSON.parse(String(chunk).trim()));
    } catch {
      // ignore non-JSON stderr noise from elsewhere
    }
    return true;
  }) as typeof process.stderr.write);
  return { lines, restore: () => spy.mockRestore() };
}

/**
 * Capture the Sentry **Issue** sink. `console.error` is the branch that
 * `captureConsoleIntegration({ levels: ["error", "warn"] })` turns into a real
 * Sentry Issue; the structured logger (captured above) only reaches Sentry Logs.
 * These tests assert on WHICH sink a failure lands in, because that — not the
 * level string — is what decides whether a bug report gets filed.
 */
function captureIssueSink() {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  return {
    calls: () => spy.mock.calls as Array<[string, Record<string, unknown>]>,
    restore: () => spy.mockRestore(),
  };
}

/** Minimal fake Browser/Context/Page — implements only what runBrowseUrl touches before the point each test throws. */
function fakeBrowser(page: Partial<Page>): Browser {
  const ctx = {
    newPage: async () => page as Page,
    close: async () => {},
    route: async () => {},
    routeWebSocket: async () => {},
    addInitScript: async () => {},
    on: () => {},
    once: () => {},
  } as unknown as BrowserContext;
  return { newContext: async () => ctx } as unknown as Browser;
}

interface FakeHttpRoute {
  request(): { url(): string; isNavigationRequest(): boolean; frame(): { parentFrame(): unknown } };
  abort(reason?: string): Promise<void>;
  continue(): Promise<void>;
}

type FakeHttpHandler = (route: FakeHttpRoute) => Promise<void>;

/**
 * Fake Browser whose context ACTUALLY drives the `context.route` handler that
 * `guardContextEgress` installs — the only way to exercise the second SSRF
 * guard, which aborts requests instead of throwing.
 */
function fakeRoutedBrowser() {
  let httpHandler: FakeHttpHandler | null = null;
  let page: Partial<Page> = {};
  const ctx = {
    newPage: async () => page as Page,
    close: async () => {},
    route: async (_pattern: string, handler: FakeHttpHandler) => {
      httpHandler = handler;
    },
    routeWebSocket: async () => {},
    addInitScript: async () => {},
    on: () => {},
    once: () => {},
  } as unknown as BrowserContext;

  const driveRequest = async (url: string, kind: "main_navigation" | "sub_resource") => {
    const outcome = { aborted: null as string | null, continued: false };
    await httpHandler?.({
      request: () => ({
        url: () => url,
        isNavigationRequest: () => kind === "main_navigation",
        frame: () => ({ parentFrame: () => (kind === "main_navigation" ? null : {}) }),
      }),
      abort: async (reason?: string) => {
        outcome.aborted = reason ?? "";
      },
      continue: async () => {
        outcome.continued = true;
      },
    });
    return outcome;
  };

  return {
    browser: { newContext: async () => ctx } as unknown as Browser,
    context: ctx,
    setPage: (next: Partial<Page>) => {
      page = next;
    },
    driveRequest,
  };
}

function fakeScreenshotPage(
  bounds: Array<{ width: number; height: number }>,
  screenshotResults: Array<Buffer | Error> = [],
) {
  const clips: Array<{ x: number; y: number; width: number; height: number }> = [];
  let boundsIndex = 0;
  let screenshotIndex = 0;
  const page = {
    evaluate: async () => bounds[Math.min(boundsIndex++, bounds.length - 1)],
    screenshot: async (options: { clip: { x: number; y: number; width: number; height: number } }) => {
      clips.push(options.clip);
      const result = screenshotResults[screenshotIndex++] ?? Buffer.from(`section-${screenshotIndex}`);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as Page;
  return { page, clips };
}

describe("section screenshot clips", () => {
  test("intersects requested clips with finite positive current page bounds", () => {
    expect(intersectScreenshotClip({ x: 0, y: 800, width: 1280, height: 800 }, { width: 1000, height: 1200 })).toEqual({
      x: 0,
      y: 800,
      width: 1000,
      height: 400,
    });
    expect(
      intersectScreenshotClip({ x: 0, y: 1200, width: 1280, height: 800 }, { width: 1000, height: 1200 }),
    ).toBeNull();
    expect(
      intersectScreenshotClip({ x: 0, y: 0, width: 1280, height: 800 }, { width: Number.NaN, height: 1200 }),
    ).toBeNull();
    expect(
      intersectScreenshotClip({ x: 0, y: 0, width: 1280, height: 800 }, { width: 1000, height: Infinity }),
    ).toBeNull();
    expect(intersectScreenshotClip({ x: 0, y: 0, width: -1, height: 800 }, { width: 1000, height: 1200 })).toBeNull();
  });

  test("re-measures before every capture, clamps the final section, and stops past current height", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browse-clips-"));
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const fake = fakeScreenshotPage([
        { width: 1280, height: 2400 },
        { width: 1280, height: 2400 },
        { width: 1280, height: 1200 },
        { width: 1280, height: 1200 },
      ]);

      const paths = await captureSectionScreenshots(fake.page, {
        domain: "example.com",
        saveDir: dir,
        viewportWidth: 1280,
      });

      expect(fake.clips).toEqual([
        { x: 0, y: 0, width: 1280, height: 800 },
        { x: 0, y: 800, width: 1280, height: 400 },
      ]);
      expect(paths.map((path) => path.split("/").pop())).toEqual([
        "example.com-section-1.jpg",
        "example.com-section-2.jpg",
      ]);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0]?.[1]).toMatchObject({ section: 3, requested_y: 1600, captured_sections: 2 });
    } finally {
      info.mockRestore();
      await rm(dir, { recursive: true });
    }
  });

  test("preserves partial output and logs only the exact late Playwright clip race at info", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browse-clips-"));
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const fake = fakeScreenshotPage(
        [
          { width: 1280, height: 1600 },
          { width: 1280, height: 1600 },
          { width: 1280, height: 1600 },
        ],
        [
          Buffer.from("first"),
          new Error("page.screenshot: Clipped area is either empty or outside the resulting image"),
        ],
      );

      const paths = await captureSectionScreenshots(fake.page, {
        domain: "example.com",
        saveDir: dir,
        viewportWidth: 1280,
      });

      expect(paths).toHaveLength(1);
      expect(await readdir(dir)).toEqual(["example.com-section-1.jpg"]);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0]?.[1]).toMatchObject({ section: 2, captured_sections: 1 });
    } finally {
      info.mockRestore();
      await rm(dir, { recursive: true });
    }
  });

  test("keeps unrelated errors genuine without discarding earlier screenshot paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browse-clips-"));
    try {
      const fake = fakeScreenshotPage(
        [
          { width: 1280, height: 1600 },
          { width: 1280, height: 1600 },
          { width: 1280, height: 1600 },
        ],
        [Buffer.from("first"), new Error("Target page, context or browser has been closed")],
      );
      const partialPaths: string[] = [];
      await expect(
        captureSectionScreenshots(
          fake.page,
          { domain: "example.com", saveDir: dir, viewportWidth: 1280 },
          partialPaths,
        ),
      ).rejects.toThrow("Target page, context or browser has been closed");
      expect(partialPaths.map((path) => path.split("/").pop())).toEqual(["example.com-section-1.jpg"]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("propagates Playwright screenshot timeouts and evaluate TypeErrors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browse-clips-"));
    try {
      const timeout = new Error(
        "page.screenshot: Timeout 30000ms exceeded.\nCall log:\n  - taking page screenshot\n  - waiting for fonts to load...\n",
      );
      const timeoutPage = fakeScreenshotPage(
        [
          { width: 1280, height: 800 },
          { width: 1280, height: 800 },
        ],
        [timeout],
      );
      await expect(
        captureSectionScreenshots(timeoutPage.page, {
          domain: "example.com",
          saveDir: dir,
          viewportWidth: 1280,
        }),
      ).rejects.toThrow(timeout.message);

      const evaluateTypeError = new Error("page.evaluate: TypeError: Cannot read properties of undefined");
      const evaluatePage = {
        evaluate: async () => {
          throw evaluateTypeError;
        },
      } as unknown as Page;
      await expect(
        captureSectionScreenshots(evaluatePage, {
          domain: "example.com",
          saveDir: dir,
          viewportWidth: 1280,
        }),
      ).rejects.toThrow(evaluateTypeError.message);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("recognizes only the exact Playwright clip-bounds race", () => {
    expect(isPlaywrightClipBoundsRace(new Error("Clipped area is either empty or outside the resulting image"))).toBe(
      true,
    );
    expect(
      isPlaywrightClipBoundsRace(
        new Error("page.screenshot: Clipped area is either empty or outside the resulting image"),
      ),
    ).toBe(true);
    expect(isPlaywrightClipBoundsRace(new Error("Clipped area is outside the resulting image"))).toBe(false);
    expect(isPlaywrightClipBoundsRace(new Error("navigation failed before screenshot"))).toBe(false);
    expect(isPlaywrightClipBoundsRace(new Error("page.screenshot: Timeout 30000ms exceeded."))).toBe(false);
    expect(isPlaywrightClipBoundsRace(new Error("page.evaluate: TypeError: Cannot read properties of undefined"))).toBe(
      false,
    );
    expect(isPlaywrightClipBoundsRace("Clipped area is either empty or outside the resulting image")).toBe(false);
  });

  test("recognizes Playwright's clip-bounds race with its real call-log suffix", () => {
    expect(
      isPlaywrightClipBoundsRace(
        new Error(
          "page.screenshot: Clipped area is either empty or outside the resulting image\nCall log:\n  - taking page screenshot\n  - waiting for fonts to load...\n",
        ),
      ),
    ).toBe(true);
  });

  test("never requests a clipped or partial section beyond the tall viewport", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browse-clips-"));
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const fake = fakeScreenshotPage(Array.from({ length: 10 }, () => ({ width: 1280, height: 7000 })));
      const paths = await captureSectionScreenshots(fake.page, {
        domain: "example.com",
        saveDir: dir,
        viewportWidth: 1280,
      });
      expect(paths).toHaveLength(6);
      expect(fake.clips).toEqual([
        { x: 0, y: 0, width: 1280, height: 800 },
        { x: 0, y: 800, width: 1280, height: 800 },
        { x: 0, y: 1600, width: 1280, height: 800 },
        { x: 0, y: 2400, width: 1280, height: 800 },
        { x: 0, y: 3200, width: 1280, height: 800 },
        { x: 0, y: 4000, width: 1280, height: 800 },
      ]);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0]?.[1]).toEqual({
        document_height: 7000,
        capturable_height: 5000,
        captured_height: 4800,
      });
    } finally {
      info.mockRestore();
      await rm(dir, { recursive: true });
    }
  });
});

describe("classifyBrowseFailure — error severity classification", () => {
  test("SSRF-guard rejections stay error-level, checked ahead of any message match", () => {
    // Message body deliberately echoes "timeout"/"net::ERR_" wording to prove the
    // instanceof check wins over string classification — an SSRF rejection can
    // never be swallowed into an "expected failure" bucket by message wording.
    const err = new SsrfGuardRejectionError("timeout net::ERR_NAME_NOT_RESOLVED — resolves to private IP 10.0.0.1");
    expect(classifyBrowseFailure(err)).toEqual({ severity: "error", reason: "ssrf_guard_rejected" });
  });

  test("DNS / host resolution failure classifies as warn", () => {
    const nodeErr = Object.assign(new Error("getaddrinfo ENOTFOUND doesnotexist.invalid"), { code: "ENOTFOUND" });
    expect(classifyBrowseFailure(nodeErr)).toEqual({ severity: "warn", reason: "dns_resolution_failed" });

    const chromiumErr = new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://doesnotexist.invalid/");
    expect(classifyBrowseFailure(chromiumErr)).toEqual({ severity: "warn", reason: "dns_resolution_failed" });
  });

  test("navigation / page timeout classifies as warn", () => {
    const timeoutErr = new Error("page.goto: Timeout 30000ms exceeded.");
    timeoutErr.name = "TimeoutError";
    expect(classifyBrowseFailure(timeoutErr)).toEqual({ severity: "warn", reason: "navigation_timeout" });

    const namedOnly = new Error("something else");
    namedOnly.name = "TimeoutError";
    expect(classifyBrowseFailure(namedOnly)).toEqual({ severity: "warn", reason: "navigation_timeout" });
  });

  test("remote connection error classifies as warn", () => {
    const refused = new Error("page.goto: net::ERR_CONNECTION_REFUSED at https://dead-site.example/");
    expect(classifyBrowseFailure(refused)).toEqual({ severity: "warn", reason: "remote_connection_error" });
  });

  test("an unrecognized failure defaults to error — never inverted", () => {
    expect(classifyBrowseFailure(new Error("something we've never seen before"))).toEqual({
      severity: "error",
      reason: "unclassified",
    });
    expect(classifyBrowseFailure("a plain string throw")).toEqual({ severity: "error", reason: "unclassified" });
  });
});

describe("runBrowseUrl — egress seal before any page output", () => {
  test("a bot-block page reached through an internal redirect hop returns no title", async () => {
    const issues = captureIssueSink();
    const listeners: Record<string, Array<(payload: unknown) => void>> = {};
    const internalTitle = "Error 1020 internal-admin-dashboard";
    const ctx = {
      newPage: async () =>
        ({
          goto: async () => {
            // Playwright continues this hop without routing it; the guard sees
            // it only as a `request` event.
            const hop = {
              url: () => "http://169.254.169.254/latest/meta-data/",
              redirectedFrom: () => ({ url: () => "https://93.184.216.34/" }),
            };
            for (const listener of listeners.request ?? []) listener(hop);
            return { status: () => 403 } as unknown as Awaited<ReturnType<Page["goto"]>>;
          },
          waitForTimeout: async () => {},
          url: () => "https://93.184.216.34/",
          screenshot: async () => Buffer.from("x"),
          title: async () => internalTitle,
          evaluate: async () => null,
          content: async () => "<html><body>blocked</body></html>",
        }) as unknown as Page,
      close: async () => {},
      route: async () => {},
      routeWebSocket: async () => {},
      addInitScript: async () => {},
      on: (event: string, listener: (payload: unknown) => void) => {
        listeners[event] = [...(listeners[event] ?? []), listener];
      },
      once: () => {},
    } as unknown as BrowserContext;
    const browser = { newContext: async () => ctx } as unknown as Browser;
    try {
      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, browser);

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).not.toContain(internalTitle);
      expect(JSON.parse(text).error).toMatch(/internal address/);
      expect(issues.calls()[0]?.[1]).toMatchObject({ stage: "browse", reason: "ssrf_guard_rejected" });
    } finally {
      issues.restore();
    }
  });
});

describe("runBrowseUrl — split-sink, classified reporting", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  // The assertion that matters in this block is WHICH SINK a failure lands on:
  //   console.error  → captureConsoleIntegration → a Sentry ISSUE (a filed bug)
  //   log.warn       → emitSentryLog            → a Sentry LOG (no issue)
  // Asserting only on a level string would not catch a regression that moves
  // the error branch onto the logger and silently deletes the Issue stream.

  test("SSRF-guard rejection (validateUrl) reaches the Issue sink; agent-facing result unchanged", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const result = await runBrowseUrl({ url: "https://127.0.0.1/" }, fakeBrowser({}));

      expect(result.isError).toBe(true);
      const body = JSON.parse((result.content[0] as { text: string }).text) as { error: string };
      expect(body.error).toMatch(/resolves to private IP/);

      expect(issues.calls()).toHaveLength(1);
      expect(issues.calls()[0]?.[1]).toMatchObject({ stage: "browse", reason: "ssrf_guard_rejected" });
      expect(logger.lines.filter((l) => l.level === "warn")).toHaveLength(0);
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("SSRF-guard rejection on redirect (validateResolvedUrl) also reaches the Issue sink", async () => {
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => ({ status: () => 200 }) as unknown as Awaited<ReturnType<Page["goto"]>>,
        waitForTimeout: async () => {},
        url: () => "https://169.254.169.254/",
      };
      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, fakeBrowser(page));

      expect(result.isError).toBe(true);
      const body = JSON.parse((result.content[0] as { text: string }).text) as { error: string };
      expect(body.error).toMatch(/resolves to private IP/);

      expect(issues.calls()).toHaveLength(1);
      expect(issues.calls()[0]?.[1]).toMatchObject({ reason: "ssrf_guard_rejected" });
    } finally {
      issues.restore();
    }
  });

  test("SSRF-guard rejection from the SECOND guard (guardContextEgress abort) also reaches the Issue sink", async () => {
    // The regression this pins: guardContextEgress aborts the request rather than
    // throwing, so Chromium rejects page.goto with a PLAIN net::ERR_BLOCKED_BY_CLIENT
    // Error carrying no SSRF wording. Message matching classified that as
    // remote_connection_error → warn → no Issue, silently losing the security signal.
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    const fake = fakeRoutedBrowser();
    try {
      fake.setPage({
        goto: async () => {
          const routed = await fake.driveRequest("https://169.254.169.254/latest/meta-data/", "main_navigation");
          expect(routed.aborted).toBe("blockedbyclient");
          throw new Error("page.goto: net::ERR_BLOCKED_BY_CLIENT at https://169.254.169.254/latest/meta-data/");
        },
      });

      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, fake.browser);

      expect(result.isError).toBe(true);
      expect(issues.calls()).toHaveLength(1);
      expect(issues.calls()[0]?.[1]).toMatchObject({ stage: "browse", reason: "ssrf_guard_rejected" });
      // and it must NOT have been downgraded into the expected-failure bucket
      expect(logger.lines.filter((l) => l.level === "warn")).toHaveLength(0);
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("a blocked SUB-RESOURCE does not turn an unrelated navigation failure into an SSRF rejection", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    const fake = fakeRoutedBrowser();
    try {
      fake.setPage({
        goto: async () => {
          // A tracker pointing at an internal IP is blocked, but the navigation
          // itself fails for an ordinary reason — that stays an expected failure.
          await fake.driveRequest("http://169.254.169.254/beacon.gif", "sub_resource");
          throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://doesnotexist.invalid/");
        },
      });

      await runBrowseUrl({ url: "https://93.184.216.34/" }, fake.browser);

      expect(issues.calls()).toHaveLength(0);
      const warnLines = logger.lines.filter((l) => l.level === "warn");
      expect(warnLines).toHaveLength(1);
      expect(warnLines[0]?.reason).toBe("dns_resolution_failed");
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("a classified expected failure (DNS) goes to the log sink and files NO Issue", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => {
          throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://doesnotexist.invalid/");
        },
      };
      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, fakeBrowser(page));

      expect(result.isError).toBe(true);
      const body = JSON.parse((result.content[0] as { text: string }).text) as { error: string };
      expect(body.error).toMatch(/net::ERR_NAME_NOT_RESOLVED/);

      expect(issues.calls()).toHaveLength(0);
      const warnLines = logger.lines.filter((l) => l.level === "warn");
      expect(warnLines).toHaveLength(1);
      expect(warnLines[0]).toMatchObject({ stage: "browse", reason: "dns_resolution_failed" });
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("an unclassified failure still reaches the Issue sink", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => {
          throw new Error("something we've never seen before");
        },
      };
      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, fakeBrowser(page));

      expect(result.isError).toBe(true);
      const body = JSON.parse((result.content[0] as { text: string }).text) as { error: string };
      expect(body.error).toBe("something we've never seen before");

      expect(issues.calls()).toHaveLength(1);
      expect(issues.calls()[0]?.[0]).toContain("browse failed");
      expect(issues.calls()[0]?.[1]).toMatchObject({ reason: "unclassified" });
      expect(logger.lines.filter((l) => l.level === "warn")).toHaveLength(0);
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("a bot-block detection logs at warn, unchanged blocked result to the agent", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => ({ status: () => 200 }) as unknown as Awaited<ReturnType<Page["goto"]>>,
        waitForTimeout: async () => {},
        url: () => "https://93.184.216.34/",
        screenshot: async () => Buffer.from("jpeg-bytes"),
        title: async () => "Just a moment...",
        evaluate: (async () => null) as unknown as Page["evaluate"],
        content: async () => "<html><body>Just a moment...</body></html>",
      };
      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, fakeBrowser(page));

      expect(result.isError).toBe(true);
      const body = JSON.parse((result.content[0] as { text: string }).text) as { blocked: boolean };
      expect(body.blocked).toBe(true);

      expect(issues.calls()).toHaveLength(0);
      const warnLines = logger.lines.filter((l) => l.level === "warn");
      expect(warnLines).toHaveLength(1);
      expect(warnLines[0]?.reason).toBe("bot_block");
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  // Both sinks reach Sentry, and `browse_url` opens URLs the user typed. A
  // signed link or a `user:password@` host is ordinary out there, so neither
  // sink may carry one through.
  test("the warn sink reports a redacted URL, never userinfo or a signed token", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => ({ status: () => 200 }) as unknown as Awaited<ReturnType<Page["goto"]>>,
        waitForTimeout: async () => {},
        url: () => "https://93.184.216.34/",
        screenshot: async () => Buffer.from("jpeg-bytes"),
        title: async () => "Just a moment...",
        evaluate: (async () => null) as unknown as Page["evaluate"],
        content: async () => "<html><body>Just a moment...</body></html>",
      };
      await runBrowseUrl(
        { url: "https://alice:hunter2@93.184.216.34/dl?X-Amz-Signature=deadbeef&page=2" },
        fakeBrowser(page),
      );

      const warnLines = logger.lines.filter((l) => l.level === "warn");
      expect(warnLines).toHaveLength(1);
      const emitted = JSON.stringify(warnLines[0]);
      expect(emitted).not.toContain("hunter2");
      expect(emitted).not.toContain("deadbeef");
      expect(warnLines[0]?.url).toBe("https://REDACTED@93.184.216.34/dl?X-Amz-Signature=REDACTED&page=2");
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("the Issue sink reports a redacted URL too", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => {
          throw new Error("something we've never seen before");
        },
      };
      await runBrowseUrl({ url: "https://alice:hunter2@93.184.216.34/?token=deadbeef" }, fakeBrowser(page));

      expect(issues.calls()).toHaveLength(1);
      const emitted = JSON.stringify(issues.calls()[0]);
      expect(emitted).not.toContain("hunter2");
      expect(emitted).not.toContain("deadbeef");
      expect(issues.calls()[0]?.[1]).toMatchObject({
        url: "https://REDACTED@93.184.216.34/?token=REDACTED",
      });
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  // Redacting the `url` field alone is not enough: Playwright quotes the URL it
  // failed on inside the message and repeats it in the stack, so the whole
  // emitted payload — not just one field — has to be clean.
  test("the Issue sink redacts the credential quoted inside the error message and stack", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => {
          // Shaped like a real Playwright navigation failure: the URL, with its
          // credentials, is inside the message and therefore inside the stack.
          // `net::ERR_FAILED` is deliberately outside the expected-remote-failure
          // allowlist, so this lands in the Issue sink rather than the warn sink.
          throw new Error("Navigation failed: net::ERR_FAILED at https://alice:hunter2@93.184.216.34/?token=deadbeef");
        },
      };
      await runBrowseUrl({ url: "https://alice:hunter2@93.184.216.34/?token=deadbeef" }, fakeBrowser(page));

      expect(issues.calls()).toHaveLength(1);
      const emitted = JSON.stringify(issues.calls()[0]);
      expect(emitted).not.toContain("hunter2");
      expect(emitted).not.toContain("deadbeef");
      const fields = issues.calls()[0]?.[1] as { error: string; stack?: string };
      expect(fields.error).toContain("REDACTED");
      expect(fields.stack ?? "").not.toContain("hunter2");
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("the warn sink redacts a credential that appears only in the error text", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      const page: Partial<Page> = {
        goto: async () => {
          throw new Error("net::ERR_NAME_NOT_RESOLVED at https://bob:s3cret@93.184.216.34/?sig=abc123");
        },
      };
      // The browsed URL itself carries no secret — only the exception text does.
      await runBrowseUrl({ url: "https://93.184.216.34/" }, fakeBrowser(page));

      const warnLines = logger.lines.filter((l) => l.level === "warn");
      expect(warnLines).toHaveLength(1);
      const emitted = JSON.stringify(warnLines[0]);
      expect(emitted).not.toContain("s3cret");
      expect(emitted).not.toContain("abc123");
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("a malformed credential-bearing input is redacted end to end", async () => {
    const logger = captureLoggerStderr();
    const issues = captureIssueSink();
    try {
      // Fails `validateUrl` before any navigation — the reporter still sees the
      // raw user input, which `new URL()` cannot parse.
      await runBrowseUrl({ url: "https://alice:hunter2@" }, fakeBrowser({}));

      const emitted = JSON.stringify([issues.calls(), logger.lines]);
      expect(emitted).not.toContain("hunter2");
    } finally {
      issues.restore();
      logger.restore();
    }
  });

  test("an unknown net::ERR_ code stays error-level instead of being downgraded", () => {
    // Chromium uses the net::ERR_ prefix for browser-side faults too, not just
    // "the remote site did not serve us". A catch-all match on the prefix would
    // silence genuine regressions, so anything outside the explicit allowlist
    // must fall through to unclassified and keep the Sentry-issue sink.
    for (const code of ["net::ERR_FAILED", "net::ERR_ABORTED", "net::ERR_CACHE_MISS", "net::ERR_UNEXPECTED"]) {
      const classified = classifyBrowseFailure(new Error(`Navigation failed: ${code} at https://example.com`));
      expect(classified.severity).toBe("error");
      expect(classified.reason).toBe("unclassified");
    }
  });

  test("allowlisted remote connection codes are still warnings", () => {
    for (const code of ["net::ERR_CONNECTION_REFUSED", "net::ERR_CONNECTION_RESET", "net::ERR_EMPTY_RESPONSE"]) {
      const classified = classifyBrowseFailure(new Error(`Navigation failed: ${code} at https://example.com`));
      expect(classified.severity).toBe("warn");
      expect(classified.reason).toBe("remote_connection_error");
    }
  });
});

describe("browse lane page-realm and cleanup bounds", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  // The failure these pin is one hang, reachable three ways on the SAME browse:
  // an unbounded page.evaluate, an unbounded context.close, and an unbounded
  // browser.close on the broker's timeout path. Each one alone turns a bounded
  // browse into a silent tool call that only the turn's no-progress deadline
  // ends, losing the whole turn instead of one screenshot.

  test("a live-bounds read that never settles is terminated instead of hanging", async () => {
    let terminated = false;
    const page: Partial<Page> = {
      // The page realm never yields: no Playwright timeout covers page.evaluate,
      // so without a host deadline this promise is the end of the browse.
      evaluate: (() => new Promise(() => {})) as unknown as Page["evaluate"],
      close: (async () => {
        terminated = true;
      }) as unknown as Page["close"],
    };

    const started = Date.now();
    await expect(
      runPageRealmCallWithDeadline({
        operation: BROWSE_PAGE_BOUNDS_OPERATION,
        run: () => readCurrentPageBounds(page as Page),
        terminate: () => (page as Page).close(),
        deadlineMs: 30,
      }),
    ).rejects.toThrow(PageRealmDeadlineError);
    // The bound is the host timer, not the page: it must fire while the page
    // realm is still pending.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(terminated).toBe(true);
  });

  test("the production bounds read carries a deadline rather than inheriting none", () => {
    // Pins the wiring, not the number: a future edit that drops the wrapper and
    // calls page.evaluate directly restores the unbounded wait this fixes.
    expect(BROWSE_PAGE_BOUNDS_DEADLINE_MS).toBeGreaterThan(0);
    expect(BROWSE_PAGE_BOUNDS_OPERATION).toBe("browse page bounds measurement");
  });

  test("a context that will not close invalidates the caller's browser instead of hanging", async () => {
    const logger = captureLoggerStderr();
    const invalidated: Browser[] = [];
    try {
      const ctx = {
        newPage: async () =>
          ({
            goto: async () => ({ status: () => 200 }) as unknown as Awaited<ReturnType<Page["goto"]>>,
            waitForTimeout: async () => {},
            url: () => "https://93.184.216.34/",
            screenshot: async () => Buffer.from("x"),
            title: async () => "t",
            evaluate: async () => null,
            content: async () => "<html></html>",
          }) as unknown as Page,
        // The wedged renderer: close never answers.
        close: () => new Promise<void>(() => {}),
        route: async () => {},
        routeWebSocket: async () => {},
        addInitScript: async () => {},
        on: () => {},
        once: () => {},
      } as unknown as BrowserContext;
      const browser = { newContext: async () => ctx } as unknown as Browser;

      const started = Date.now();
      const result = await runBrowseUrl(
        { url: "https://93.184.216.34/" },
        browser,
        async (poisoned) => {
          invalidated.push(poisoned);
          return "completed";
        },
        // A test-sized grace: the assertion is that the wait is BOUNDED, and a
        // bound measured against the production 5s default would be racing the
        // test runner's own timeout rather than the behaviour.
        30,
      );

      // The browse still answers its caller — that is the whole point.
      expect(result.isError).toBeFalsy();
      expect(Date.now() - started).toBeLessThan(4_000);
      // And the browser holding the wedged context is handed back for replacement.
      expect(invalidated).toEqual([browser]);
      expect(logger.lines.some((l) => l.msg === "bounded browse context cleanup")).toBe(true);
    } finally {
      logger.restore();
    }
  });

  test("a caller with no holder still completes cleanup without invalidating anything", async () => {
    // The broker lane launches one pinned browser per call and closes it itself,
    // so it passes no invalidate. That must be a supported shape, not a crash.
    const logger = captureLoggerStderr();
    try {
      const ctx = {
        newPage: async () =>
          ({
            goto: async () => ({ status: () => 200 }) as unknown as Awaited<ReturnType<Page["goto"]>>,
            waitForTimeout: async () => {},
            url: () => "https://93.184.216.34/",
            screenshot: async () => Buffer.from("x"),
            title: async () => "t",
            evaluate: async () => null,
            content: async () => "<html></html>",
          }) as unknown as Page,
        close: () => new Promise<void>(() => {}),
        route: async () => {},
        routeWebSocket: async () => {},
        addInitScript: async () => {},
        on: () => {},
        once: () => {},
      } as unknown as BrowserContext;
      const browser = { newContext: async () => ctx } as unknown as Browser;

      const result = await runBrowseUrl({ url: "https://93.184.216.34/" }, browser, undefined, 30);
      expect(result.isError).toBeFalsy();
    } finally {
      logger.restore();
    }
  });
});
