/**
 * Launches one person's Xvfb + headful Chrome for Testing as their browser
 * user. Chrome's sandbox stays on (never `--no-sandbox`); CDP runs over
 * `--remote-debugging-pipe` (fds 3/4), never a TCP port. Children get an
 * explicit environment, never the host's.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { BROWSER_IMAGE_ROOT } from "@/shared/browser-contract.ts";
import { type BrowserUserIo, writeUserFile } from "./user-files.ts";
import { type BrowserUser, browserUserPaths, runAsUserArgv } from "./users.ts";

const CHROME_PATH = `${BROWSER_IMAGE_ROOT}/chrome/chrome`;
const XVFB_PATH = "/usr/bin/Xvfb";
/** The virtual screen is larger than any emulated viewport the host sets. */
const SCREEN = "2560x1600x24";
export const FIRST_DISPLAY = 90;
export const LAST_DISPLAY = 189;
const XVFB_READY_TIMEOUT_MS = 10_000;

interface ChromeLaunchOptions {
  locale: string;
  timezone: string;
  resolverRules: string;
  window: { width: number; height: number };
}

export function buildChromeArgs(profileDir: string, options: ChromeLaunchOptions): string[] {
  const args = [
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    `--lang=${options.locale}`,
    "--window-position=0,0",
    `--window-size=${options.window.width},${options.window.height}`,
    "--password-store=basic",
    "--disable-dev-shm-usage",
    // Tabs nobody looks at in the X window still render for their viewers.
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    // Uncap the 60 Hz begin-frame clock so screencast can deliver 61+ fps
    // (--disable-gpu-vsync measured no effect under Xvfb, so it is left out).
    "--disable-frame-rate-limit",
    "--hide-crash-restore-bubble",
    "--noerrdialogs",
  ];
  if (options.resolverRules) args.push(`--host-resolver-rules=${options.resolverRules}`);
  args.push("about:blank");
  return args;
}

export function buildXvfbArgs(display: number, xauthPath: string): string[] {
  return [`:${display}`, "-screen", "0", SCREEN, "-nolisten", "tcp", "-auth", xauthPath, "-noreset"];
}

/** An `.Xauthority` file with one MIT-MAGIC-COOKIE-1 entry for any host on `display`. */
export function xauthorityBytes(display: number, cookie: Uint8Array): Uint8Array {
  const field = (bytes: Uint8Array) => {
    const out = new Uint8Array(2 + bytes.length);
    out[0] = (bytes.length >> 8) & 0xff;
    out[1] = bytes.length & 0xff;
    out.set(bytes, 2);
    return out;
  };
  const enc = new TextEncoder();
  const parts = [
    new Uint8Array([0xff, 0xff]), // FamilyWild
    field(new Uint8Array()),
    field(enc.encode(String(display))),
    field(enc.encode("MIT-MAGIC-COOKIE-1")),
    field(cookie),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Root script: frees the X displays in `$2..$3` whose lock file names a pid
 * that no longer runs (an Xvfb killed without cleaning up after itself), so
 * `pickDisplay` can hand them out again. A lock whose pid is alive, that is
 * not a plain file, or that names no pid is left alone, as is a socket
 * without a lock. Root only unlinks names in the sticky `/tmp` entries,
 * never follows them; the lock is read with a timeout so a planted FIFO
 * cannot hang the host. argv: $1 the tmp dir (`/tmp`), $2 first, $3 last display.
 */
export const RECLAIM_STALE_DISPLAYS_SCRIPT = [
  "set -u",
  'tmp="$1"; first="$2"; last="$3"',
  'case "$tmp" in /*) ;; *) exit 64 ;; esac',
  'case "$first:$last" in *[!0-9:]* | :* | *:) exit 64 ;; esac',
  'for d in $(seq "$first" "$last"); do',
  '  lock="$tmp/.X$d-lock"',
  '  if test -L "$lock" || test ! -f "$lock"; then continue; fi',
  '  pid="$(timeout 1 head -c 16 -- "$lock" 2>/dev/null | tr -cd 0-9)"',
  '  test -n "$pid" || continue',
  '  if test -d "/proc/$pid" && ! grep -qs "^State:[[:space:]]*Z" "/proc/$pid/status"; then continue; fi',
  '  rm -f -- "$lock" "$tmp/.X11-unix/X$d"',
  "done",
].join("\n");

/** A free X display number, skipping any with a socket or lock on disk and any the host holds. */
export function pickDisplay(inUse: ReadonlySet<number>, exists: (path: string) => boolean = existsSync): number | null {
  for (let display = FIRST_DISPLAY; display <= LAST_DISPLAY; display += 1) {
    if (inUse.has(display)) continue;
    if (exists(`/tmp/.X11-unix/X${display}`) || exists(`/tmp/.X${display}-lock`)) continue;
    return display;
  }
  return null;
}

/** POSIX locale for `LANG` from a BCP 47 tag: `en-US` → `en_US.UTF-8`. */
export function posixLocale(locale: string): string {
  const [language, region] = locale.split("-");
  return `${language}${region && /^[A-Za-z]{2}$/.test(region) ? `_${region.toUpperCase()}` : ""}.UTF-8`;
}

export interface BrowserProcesses {
  display: number;
  chrome: ChildProcess;
  xvfb: ChildProcess;
  /** Chrome reads CDP here (fd 3). */
  cdpIn: Writable;
  /** Chrome writes CDP here (fd 4). */
  cdpOut: Readable;
}

async function waitForXvfb(display: number, xvfb: ChildProcess): Promise<void> {
  const socket = `/tmp/.X11-unix/X${display}`;
  const deadline = Date.now() + XVFB_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (xvfb.exitCode !== null) throw new Error(`Xvfb exited with ${xvfb.exitCode}`);
    if (existsSync(socket)) return;
    await Bun.sleep(50);
  }
  throw new Error("Xvfb did not start in time");
}

export async function launchBrowserProcesses(
  user: BrowserUser,
  display: number,
  options: ChromeLaunchOptions,
  io: BrowserUserIo,
): Promise<BrowserProcesses> {
  const paths = browserUserPaths(user);
  await writeUserFile(io, paths.xauth, xauthorityBytes(display, randomBytes(16)));
  const asUser = runAsUserArgv(user);
  const baseEnv = {
    HOME: paths.home,
    PATH: "/usr/bin:/bin",
    TMPDIR: paths.tmp,
    XAUTHORITY: paths.xauth,
  };
  const [setpriv, ...prefix] = asUser;
  if (!setpriv) throw new Error("setpriv argv is empty");
  const xvfb = spawn(setpriv, [...prefix, XVFB_PATH, ...buildXvfbArgs(display, paths.xauth)], {
    env: baseEnv,
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    await waitForXvfb(display, xvfb);
  } catch (error) {
    xvfb.kill("SIGKILL");
    throw error;
  }
  const chrome = spawn(setpriv, [...prefix, CHROME_PATH, ...buildChromeArgs(paths.profile, options)], {
    env: {
      ...baseEnv,
      DISPLAY: `:${display}`,
      TZ: options.timezone,
      LANG: posixLocale(options.locale),
      LANGUAGE: options.locale.replace("-", "_"),
      XDG_CONFIG_HOME: `${paths.home}/.config`,
      XDG_CACHE_HOME: `${paths.home}/.cache`,
    },
    // Chrome's stderr carries URLs it loads; it never reaches the host log.
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const cdpIn = chrome.stdio[3] as Writable | null;
  const cdpOut = chrome.stdio[4] as Readable | null;
  if (!cdpIn || !cdpOut) {
    chrome.kill("SIGKILL");
    xvfb.kill("SIGKILL");
    throw new Error("Chrome's CDP pipe is missing");
  }
  return { display, chrome, xvfb, cdpIn, cdpOut };
}
