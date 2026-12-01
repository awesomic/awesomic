/**
 * The only files the host writes as root, all in root-owned system
 * directories no browser user can change: its pidfile (the worker finds and
 * stops a running host by it) and Chrome's managed policy. Each is written to
 * a fresh temporary name (`wx`: never through an existing entry) and renamed
 * into place.
 */
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export const BROWSER_HOST_PIDFILE = "/run/awesomic-browser-host.pid";

/**
 * Chrome for Testing reads managed policy from `/etc/opt/chrome_for_testing`
 * (its own branding); branded Chrome from `/etc/opt/chrome`. Both get the same
 * file so a Chrome of either branding is locked down.
 */
export const CHROME_POLICY_FILES = [
  "/etc/opt/chrome_for_testing/policies/managed/awesomic-browser.json",
  "/etc/opt/chrome/policies/managed/awesomic-browser.json",
] as const;

/**
 * Nothing in a person's browser may reach Chrome's own pages, DevTools, local
 * files or extensions, download, sign in, sync, or save passwords and cards:
 * the person sees only web pages, and the profile holds only their web session.
 *
 * Not `DeveloperToolsAvailability: 2`: Chrome applies it to every CDP client,
 * the host's own pipe included (`IsInspectionAllowed` in
 * chrome/browser/devtools/devtools_availability_checker.cc), so the host could
 * not attach to a single tab. DevTools stays shut by the blocklist below (its
 * frontend is a devtools:// page), the host's accelerator denylist, and the
 * host closing any devtools:// target.
 */
export const CHROME_MANAGED_POLICY = {
  URLBlocklist: ["chrome://*", "devtools://*", "file://*", "chrome-extension://*", "view-source:*"],
  DownloadRestrictions: 3,
  BrowserSignin: 0,
  SyncDisabled: true,
  PasswordManagerEnabled: false,
  AutofillCreditCardEnabled: false,
  PromptForDownloadLocation: false,
} as const;

/** Writes `text` to `path` as root, 0644, through a fresh temporary file renamed into place. */
export function writeRootFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const temporary = `${path}.${process.pid}.tmp`;
  const fd = openSync(temporary, "wx", 0o644);
  try {
    writeSync(fd, text);
    fchmodSync(fd, 0o644);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

export function writeChromePolicy(write: (path: string, text: string) => void = writeRootFile): void {
  const text = `${JSON.stringify(CHROME_MANAGED_POLICY, null, 2)}\n`;
  for (const path of CHROME_POLICY_FILES) write(path, text);
}

export function writePidfile(pid: number = process.pid): void {
  writeRootFile(BROWSER_HOST_PIDFILE, `${pid}\n`);
}

/** Removes the pidfile if it is still this process's (a newer host may have replaced it). */
export function removePidfile(pid: number = process.pid): void {
  let text: string;
  try {
    text = readFileSync(BROWSER_HOST_PIDFILE, "utf8");
  } catch {
    // Already gone: nothing names this process any more.
    return;
  }
  if (text.trim() === String(pid)) unlinkSync(BROWSER_HOST_PIDFILE);
}
