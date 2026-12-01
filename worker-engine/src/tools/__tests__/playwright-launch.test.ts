/**
 * Tests for `playwright-launch.ts` — Fix-C headless audit helper.
 *
 * Mocks `chromium.launch` and asserts the option matrix the helper
 * passes for the two environments we care about: Docker (CHROMIUM_PATH
 * set, executablePath wins) and dev (no env, channel: chromium-headless-shell).
 * Pinning these is load-bearing — if Playwright defaults silently change
 * to "channel: chromium" the macOS dev Dock-pop returns.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const launchSpy = mock(
  async (_options: unknown) =>
    ({
      /* fake browser */
    }) as unknown,
);

mock.module("playwright-core", () => ({
  chromium: { launch: launchSpy },
}));

import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHROMIUM_LAUNCH_TIMEOUT_MS,
  chromiumArgsForProcAccess,
  directoryOpens,
  launchHeadlessChromium,
} from "../playwright-launch";

let originalChromiumPath: string | undefined;

beforeEach(() => {
  launchSpy.mockReset();
  launchSpy.mockImplementation(
    async (_options: unknown) =>
      ({
        /* fake browser */
      }) as unknown,
  );
  originalChromiumPath = process.env.CHROMIUM_PATH;
  delete process.env.CHROMIUM_PATH;
});

afterEach(() => {
  if (originalChromiumPath === undefined) {
    delete process.env.CHROMIUM_PATH;
  } else {
    process.env.CHROMIUM_PATH = originalChromiumPath;
  }
});

describe("launchHeadlessChromium", () => {
  test("dev (no CHROMIUM_PATH) → channel: chromium-headless-shell", async () => {
    await launchHeadlessChromium();

    expect(launchSpy).toHaveBeenCalledTimes(1);
    const options = launchSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.headless).toBe(true);
    expect(options.channel).toBe("chromium-headless-shell");
    // Must NOT pass executablePath in dev — that defeats the channel selection.
    expect(options.executablePath).toBeUndefined();
  });

  test("Docker (CHROMIUM_PATH set) → executablePath wins, channel omitted", async () => {
    process.env.CHROMIUM_PATH = "/usr/bin/chromium";

    await launchHeadlessChromium();

    const options = launchSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.headless).toBe(true);
    expect(options.executablePath).toBe("/usr/bin/chromium");
    // Must NOT also pass channel — Playwright treats channel + executablePath
    // as conflicting and the binary lookup becomes ambiguous.
    expect(options.channel).toBeUndefined();
  });

  test("default args present on every launch", async () => {
    await launchHeadlessChromium();
    const options = launchSpy.mock.calls[0]?.[0] as { args: string[] };
    expect(options.args).toContain("--no-sandbox");
    expect(options.args).toContain("--disable-dev-shm-usage");
    expect(options.args).toContain("--disable-gpu");
  });

  test("caller args are appended to defaults (extension, not replacement)", async () => {
    await launchHeadlessChromium({ args: ["--font-render-hinting=none"] });
    const options = launchSpy.mock.calls[0]?.[0] as { args: string[] };
    expect(options.args).toContain("--no-sandbox");
    expect(options.args).toContain("--disable-dev-shm-usage");
    expect(options.args).toContain("--disable-gpu");
    expect(options.args).toContain("--font-render-hinting=none");
  });

  test("caller LaunchOptions (e.g. timeout) flow through", async () => {
    await launchHeadlessChromium({ timeout: 90_000 });
    const options = launchSpy.mock.calls[0]?.[0] as { timeout?: number };
    expect(options.timeout).toBe(90_000);
  });

  test("applies the generous default launch timeout when the caller sets none (cold VM start)", async () => {
    await launchHeadlessChromium();
    const options = launchSpy.mock.calls[0]?.[0] as { timeout?: number };
    expect(options.timeout).toBe(CHROMIUM_LAUNCH_TIMEOUT_MS);
    expect(CHROMIUM_LAUNCH_TIMEOUT_MS).toBeGreaterThan(30_000); // above Playwright's default
  });

  test("headless cannot be overridden — always true", async () => {
    // Even if a caller mistakenly passes headless:false the helper forces
    // true. We do NOT support a "show the browser" mode; the whole point
    // of this helper is to never spawn a UI window.
    await launchHeadlessChromium({ headless: false } as never);
    const options = launchSpy.mock.calls[0]?.[0] as { headless: boolean };
    expect(options.headless).toBe(true);
  });
});

describe("chromiumArgsForProcAccess", () => {
  // A runner VM's agent confinement grants no /proc; Chromium's zygote and GPU
  // process abort there (FATAL proc_util.cc) unless it starts without them.
  test("an unreadable /proc starts Chromium without a zygote and draws in the browser process", () => {
    expect(chromiumArgsForProcAccess(() => false)).toEqual(["--no-zygote", "--in-process-gpu"]);
  });

  test("a readable /proc changes nothing", () => {
    expect(chromiumArgsForProcAccess(() => true)).toEqual([]);
  });

  test("this unconfined test process reads /proc, so its launches keep the default flags", async () => {
    await launchHeadlessChromium();
    const options = launchSpy.mock.calls[0]?.[0] as { args: string[] };
    expect(options.args).not.toContain("--no-zygote");
    expect(options.args).not.toContain("--in-process-gpu");
  });

  test("the probe opens the directory: Bun's lazy opendirSync said yes on a runner VM where /proc is denied", async () => {
    const root = await mkdtemp(join(tmpdir(), "somic-proc-probe-"));
    try {
      expect(directoryOpens(root)).toBe(true);
      expect(directoryOpens(join(root, "missing"))).toBe(false);
      if (process.getuid?.() !== 0) {
        await chmod(root, 0o000);
        expect(directoryOpens(root)).toBe(false);
      }
    } finally {
      await chmod(root, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });
});
