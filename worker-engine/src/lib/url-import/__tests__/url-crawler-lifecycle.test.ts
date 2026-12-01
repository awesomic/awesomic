/**
 * Chromium lifecycle regression tests for `crawlUrl`.
 *
 * The crawl worker is the one production path that owns a Chromium process
 * per job. Before this suite, `newContext()` was created OUTSIDE the try that
 * guards cleanup, so a browser that died between launch and first use was
 * never closed — it outlived the job for the whole life of the worker, and a
 * later launch timed out because of an orphan nobody could see.
 *
 * Both cases below assert the same invariant from the two directions it can
 * break: whatever throws on the setup path, a browser THIS function launched
 * is always closed. An injected browser (`options.browser`) is the caller's to
 * close, so these tests deliberately do not pass one — that is exactly the
 * ownership branch the leak lived in.
 */

import { describe, expect, mock, test } from "bun:test";

const launchHeadlessChromiumSpy = mock(async (_options?: unknown) => ({}) as never);

mock.module("@/tools/playwright-launch.ts", () => ({
  launchHeadlessChromium: launchHeadlessChromiumSpy,
}));

const { crawlUrl } = await import("../url-crawler.ts");

/** Minimal Browser stand-in: only the surface `crawlUrl` touches before it fails. */
function fakeBrowser(overrides: { newContext: () => Promise<unknown> }) {
  const closeCalls: number[] = [];
  const browser = {
    newContext: overrides.newContext,
    close: mock(async () => {
      closeCalls.push(Date.now());
    }),
  };
  return { browser, closeCalls };
}

describe("crawlUrl — owned Chromium is always closed", () => {
  test("closes the browser when newContext() throws", async () => {
    const { browser } = fakeBrowser({
      newContext: async () => {
        throw new Error("browser has disconnected");
      },
    });
    launchHeadlessChromiumSpy.mockImplementation(async () => browser as never);

    await expect(crawlUrl("http://example.com", { allowHttp: true })).rejects.toThrow("browser has disconnected");

    // The leak: without the fix this is 0 and the Chromium process survives.
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  test("closes the browser even when context.close() throws", async () => {
    const context = {
      newPage: async () => {
        throw new Error("page crashed");
      },
      close: mock(async () => {
        throw new Error("context close failed");
      }),
      // The egress guard every crawl context installs.
      route: async () => {},
      routeWebSocket: async () => {},
      addInitScript: async () => {},
      on: () => {},
      once: () => {},
    };
    const { browser } = fakeBrowser({ newContext: async () => context });
    launchHeadlessChromiumSpy.mockImplementation(async () => browser as never);

    await expect(crawlUrl("http://example.com", { allowHttp: true })).rejects.toThrow();

    // A throwing context close must not swallow the browser close after it.
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(browser.close).toHaveBeenCalledTimes(1);
  });
});
