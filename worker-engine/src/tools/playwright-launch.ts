/**
 * Single launch helper for headless Chromium — Fix-C / F-A audit.
 *
 * Centralises the channel-vs-executablePath logic so every Playwright
 * launch in the worker behaves identically:
 *   - In production Docker (`CHROMIUM_PATH` env set), we point at the
 *     system Chromium binary baked into the image.
 *   - In dev (no env set), we use the bundled `chromium-headless-shell`
 *     channel — a stripped-down headless-only binary with no UI
 *     components. The plain `chromium` channel = full Chrome, which
 *     registers a Dock icon on macOS even under `headless: true` and
 *     steals focus the moment it spawns.
 *
 * Setup requirement on dev machines:
 *   `bunx playwright install chromium-headless-shell`
 *
 * `scripts/setup-worktree.sh` runs this for new workspaces. CI / Docker
 * images do their own install during build.
 *
 * AGENTS.md § Large-file rule — extracted from 7 inline copies (mcp-browser.ts,
 * web-grab-capture.ts, page-screenshot.ts, pdf renderer, pptx-screens,
 * pptx-editable, pdf-export-service). Future Playwright launches go
 * through here so they don't accidentally re-introduce the macOS dev
 * Dock-pop bug. Registered in helpers-registry.md.
 */

import { closeSync, openSync } from "node:fs";
import { type Browser, chromium, type LaunchOptions } from "playwright-core";
import {
  type CleanupOutcome,
  PLAYWRIGHT_CLEANUP_DEADLINE_MS,
  runCleanupWithDeadline,
} from "./browser/page-realm-deadline.ts";

/**
 * Default flags every launch site wants:
 *   - `--no-sandbox`: required when running as root in containers, harmless on macOS dev.
 *   - `--disable-dev-shm-usage`: small `/dev/shm` in containers can crash Chromium otherwise.
 *   - `--disable-gpu`: GPU acceleration adds nothing for headless screenshots/PDFs.
 */
const DEFAULT_ARGS: readonly string[] = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];

/**
 * Chromium's zygote and GPU processes open the `/proc` directory when they start and
 * abort when they cannot (`FATAL:sandbox/linux/services/proc_util.cc`). A runner VM's
 * filesystem confinement grants no `/proc`, so there Chromium starts without a zygote
 * and draws in the browser process; where `/proc` is readable nothing changes.
 */
const UNREADABLE_PROC_ARGS: readonly string[] = ["--no-zygote", "--in-process-gpu"];

/** Whether this process may open `path` as a directory. Bun's `opendirSync` opens lazily, so it cannot tell. */
export function directoryOpens(path: string): boolean {
  try {
    closeSync(openSync(path, "r"));
    return true;
  } catch {
    return false;
  }
}

function procDirectoryReadable(): boolean {
  return process.platform !== "linux" || directoryOpens("/proc");
}

/** The extra Chromium flags this process's view of `/proc` needs. */
export function chromiumArgsForProcAccess(procReadable: () => boolean = procDirectoryReadable): readonly string[] {
  return procReadable() ? [] : UNREADABLE_PROC_ARGS;
}

/**
 * Browser-process launch budget. Playwright's default is 30s, which a cold
 * chromium-headless-shell start inside a CPU-constrained Vercel microVM (the
 * in-sandbox browser/quality MCP) can blow under load — surfacing to the agent
 * as "Chromium launch timed out" so it can't visually self-verify its output.
 * 120s gives generous headroom; the browser is a cached singleton, so only the
 * first launch per session pays it. Callers may override via `options.timeout`.
 */
export const CHROMIUM_LAUNCH_TIMEOUT_MS = 120_000;

/**
 * One absolute wall-clock for terminal cleanup, including a cold launch that
 * was already authorized before shutdown and the bounded browser close after
 * it resolves. The scheduling slack prevents the outer terminal timer from
 * racing the browser-close timer when both legal inner budgets expire at the
 * same millisecond. Exiting sooner can orphan a Chromium child spawned before
 * Playwright's launch promise settles.
 */
export const SHARED_CHROMIUM_TERMINAL_SCHEDULING_SLACK_MS = 1_000;

export function sharedChromiumTerminalCloseDeadlineMs(
  launchDeadlineMs: number = CHROMIUM_LAUNCH_TIMEOUT_MS,
  cleanupDeadlineMs: number = PLAYWRIGHT_CLEANUP_DEADLINE_MS,
): number {
  return launchDeadlineMs + cleanupDeadlineMs + SHARED_CHROMIUM_TERMINAL_SCHEDULING_SLACK_MS;
}

export const SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS = sharedChromiumTerminalCloseDeadlineMs();

/**
 * Launch Chromium with macOS-dev-safe defaults. Caller can override any
 * `LaunchOptions` field; we always set `headless: true` and pick the
 * binary-source field (`channel` vs `executablePath`) by env.
 *
 * If a caller passes `args`, they are APPENDED to the defaults rather
 * than replacing them — sites that need extra flags (font rendering,
 * fonts, etc.) get them without losing the sandbox/devshm defaults.
 * Pass `args: []` explicitly to override; we don't currently have a
 * caller that wants that and the appended-defaults behaviour matches
 * the pre-extraction inline pattern.
 */
export async function launchHeadlessChromium(options?: Partial<LaunchOptions>): Promise<Browser> {
  const callerArgs = options?.args ?? [];
  const sourceField: Pick<LaunchOptions, "channel" | "executablePath"> = process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : { channel: "chromium-headless-shell" };

  return chromium.launch({
    timeout: CHROMIUM_LAUNCH_TIMEOUT_MS,
    ...options,
    headless: true,
    args: [...DEFAULT_ARGS, ...chromiumArgsForProcAccess(), ...callerArgs],
    ...sourceField,
  });
}

/**
 * A process-wide headless Chromium that survives being asked for concurrently.
 *
 * WHY this is not `let browser` plus an `isConnected()` check: a provider sends
 * several tool calls in one assistant message, and an MCP stdio server answers
 * them concurrently. Two callers that both find the cache empty both launch,
 * and the second assignment drops the first `Browser` on the floor — its
 * Chromium process is never closed and outlives the call, for the whole life of
 * the MCP server. N concurrent capture calls therefore leave N-1 orphan
 * browsers inside a 2 vCPU / 4 GB microVM, which is how a later launch times
 * out or a running one is reclaimed mid-capture.
 *
 * Awaiting the in-flight launch instead of starting a second one means at most
 * one Chromium exists per holder, so there is never a superseded instance to
 * leak. A crashed browser (`isConnected()` false) still relaunches on the next
 * call, which is the recovery the plain cache was written for.
 */
export interface SharedHeadlessChromium {
  /** The live browser, launching one only if no launch is already in flight. */
  get(): Promise<Browser>;
  /**
   * Remove a poisoned instance from the cache before closing it under a hard
   * deadline. Passing an instance avoids invalidating a newer replacement.
   */
  invalidate(browser: Browser): Promise<CleanupOutcome>;
  /**
   * Terminal shutdown: adopt an in-flight launch, close it, and reject future gets.
   *
   * `budgetMs` is the wall-clock the *caller* still owns. This holder's own
   * `SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS` is what a cold launch may
   * legitimately need (launch + close + slack); it is not what the worker has.
   * The worker force-exits on its own timer, so a holder budget larger than the
   * remaining shutdown window is not generous — it guarantees the process dies
   * mid-close and orphans the Chromium child this holder exists to reap.
   * Passing the remaining window makes that relationship explicit instead of
   * leaving it to two constants that can silently drift apart.
   */
  close(budgetMs?: number): Promise<CleanupOutcome>;
}

/** Raised when a caller asks a terminally closed holder for another browser. */
export class SharedHeadlessChromiumClosedError extends Error {
  constructor() {
    super("Shared headless Chromium holder is closed");
    this.name = "SharedHeadlessChromiumClosedError";
  }
}

export function createSharedHeadlessChromium(
  launch: (options?: Partial<LaunchOptions>) => Promise<Browser> = launchHeadlessChromium,
  options?: Partial<LaunchOptions>,
  cleanupDeadlineMs: number = PLAYWRIGHT_CLEANUP_DEADLINE_MS,
  terminalCloseDeadlineMs?: number,
): SharedHeadlessChromium {
  const effectiveLaunchDeadlineMs = options?.timeout ?? CHROMIUM_LAUNCH_TIMEOUT_MS;
  const effectiveTerminalCloseDeadlineMs =
    terminalCloseDeadlineMs ?? sharedChromiumTerminalCloseDeadlineMs(effectiveLaunchDeadlineMs, cleanupDeadlineMs);
  let current: Browser | null = null;
  let inFlight: { promise: Promise<Browser>; browser: Browser | null } | null = null;
  let closed = false;
  let closeInFlight: Promise<CleanupOutcome> | null = null;
  const browserCleanup = new WeakMap<Browser, Promise<CleanupOutcome>>();
  // Ownership starts when a launch resolves, not when a caller eventually
  // reaches its cleanup block. A disconnected browser can be superseded while
  // an older tool still holds it; terminal close must close both generations
  // even when that older tool invalidates only after shutdown has completed.
  const ownedBrowsers = new Set<Browser>();
  // Track the underlying Playwright close operation, not its bounded caller
  // result. The caller-facing deadline may expire while Chromium is still
  // exiting; terminal shutdown must retain ownership of that live operation
  // and join it under its own remaining cleanup budget. A rejected close stays
  // as terminal cleanup debt too, so shutdown cannot report false success.
  const activeCleanup = new Set<Promise<void>>();
  let cleanupGeneration = 0;
  let cleanupFailed = false;

  const closeBrowser = async (browser: Browser): Promise<CleanupOutcome> => {
    if (current === browser) current = null;
    const existing = browserCleanup.get(browser);
    if (existing) return existing;
    const operation = Promise.resolve().then(() => browser.close());
    activeCleanup.add(operation);
    cleanupGeneration += 1;
    void operation.then(
      () => {
        ownedBrowsers.delete(browser);
        activeCleanup.delete(operation);
      },
      () => {
        cleanupFailed = true;
        activeCleanup.delete(operation);
      },
    );
    const cleanup = runCleanupWithDeadline(() => operation, cleanupDeadlineMs);
    browserCleanup.set(browser, cleanup);
    return cleanup;
  };

  return {
    async get(): Promise<Browser> {
      if (closed) throw new SharedHeadlessChromiumClosedError();
      if (current?.isConnected()) return current;
      if (inFlight) return inFlight.promise;
      // A failed launch must not be cached as a permanently pending promise:
      // clearing `inFlight` in `finally` lets the next call retry.
      const attempt: { promise: Promise<Browser>; browser: Browser | null } = {
        browser: null,
        promise: Promise.resolve(null as unknown as Browser),
      };
      attempt.promise = launch(options)
        .then((browser) => {
          attempt.browser = browser;
          ownedBrowsers.add(browser);
          if (closed) {
            // Terminal close may already have exhausted its bounded wait for a
            // cold launch. Adopt any late result and close it asynchronously.
            void closeBrowser(browser);
            throw new SharedHeadlessChromiumClosedError();
          }
          current = browser;
          return browser;
        })
        .finally(() => {
          if (inFlight === attempt) inFlight = null;
        });
      inFlight = attempt;
      return attempt.promise;
    },
    async invalidate(browser: Browser): Promise<CleanupOutcome> {
      // Always close the poisoned instance, but clear ownership only when it is
      // still current. A late cleanup must not evict a replacement.
      return closeBrowser(browser);
    },
    async close(budgetMs?: number): Promise<CleanupOutcome> {
      if (closeInFlight) return closeInFlight;
      closed = true;
      const attempt = inFlight;
      current = null;
      // A caller-supplied budget only ever narrows this holder's own deadlines.
      // The cleanup slice is reserved first so a slow launch can never consume
      // the whole window and leave nothing to actually close the browser with.
      const bounded = budgetMs !== undefined;
      const closeDeadlineMs = bounded ? Math.max(0, budgetMs) : effectiveTerminalCloseDeadlineMs;
      const cleanupSliceMs = bounded ? Math.min(cleanupDeadlineMs, closeDeadlineMs) : cleanupDeadlineMs;
      const launchWaitMs = bounded
        ? Math.min(
            effectiveLaunchDeadlineMs,
            Math.max(0, closeDeadlineMs - cleanupSliceMs - SHARED_CHROMIUM_TERMINAL_SCHEDULING_SLACK_MS),
          )
        : effectiveLaunchDeadlineMs;
      const terminalCleanup = async (): Promise<CleanupOutcome> => {
        const mergeOutcome = (outcome: CleanupOutcome, next: CleanupOutcome): CleanupOutcome => {
          if (next === "timed_out" || (next === "failed" && outcome === "completed")) return next;
          return outcome;
        };
        const launchCleanup = attempt
          ? await runCleanupWithDeadline(() => attempt.promise.catch(() => undefined), launchWaitMs)
          : "completed";
        let outcome: CleanupOutcome = launchCleanup;
        // Start every owned close before waiting. `closeBrowser` installs the
        // raw operation in the ledger synchronously, while its caller-facing
        // cleanup timer remains useful to ordinary invalidate callers. Terminal
        // shutdown joins the raw ledger once under one cleanup slice instead of
        // spending that slice once per wrapper and again on the same operation.
        for (const browser of [...ownedBrowsers]) void closeBrowser(browser);
        // `invalidate()` belongs to a tool call that can reach its finally block
        // after terminal shutdown has already started. Re-snapshot until the
        // cleanup ledger is quiescent so a late old-browser close cannot escape
        // the one terminal owner. A synchronous generation check is the
        // registration barrier: no other task can add a record between the
        // final check and this function returning.
        const joined = await runCleanupWithDeadline(async () => {
          while (true) {
            const generation = cleanupGeneration;
            const pendingCleanup = [...activeCleanup];
            if (pendingCleanup.length > 0) await Promise.allSettled(pendingCleanup);
            if (generation === cleanupGeneration && activeCleanup.size === 0) return;
          }
        }, cleanupSliceMs);
        outcome = mergeOutcome(outcome, joined);
        if (cleanupFailed) outcome = mergeOutcome(outcome, "failed");
        return outcome;
      };
      closeInFlight = (async () => {
        let outcome: CleanupOutcome = "completed";
        const bounded = await runCleanupWithDeadline(async () => {
          outcome = await terminalCleanup();
        }, closeDeadlineMs);
        return bounded === "completed" ? outcome : bounded;
      })();
      return closeInFlight;
    },
  };
}
