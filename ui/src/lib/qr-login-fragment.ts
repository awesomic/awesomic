import { parseQrFragment, QR_LOGIN_PATH, type QrLoginKind } from "./qr-login-code";

/**
 * A QR sign-in link carries its one-time code in the URL fragment
 * (`/qr#o.<code>`). Before anything can record the address — Sentry, history,
 * a reload — boot moves the code into this module and rewrites the address to
 * plain `/qr`. The page reads it from here; the code is never put back into a URL.
 */
let stashed: { kind: QrLoginKind; code: string } | null = null;

interface BootLocation {
  pathname: string;
  hash: string;
}

interface BootHistory {
  state: unknown;
  replaceState: (data: unknown, unused: string, url?: string) => void;
}

/** Called once at boot, before Sentry starts. */
export function stashQrFragmentFromLocation(location: BootLocation, history: BootHistory): void {
  if (location.pathname !== QR_LOGIN_PATH || !/^#[ro]\./.test(location.hash)) return;
  stashed = parseQrFragment(location.hash);
  // Strip even a malformed code: a fragment that looks like one never stays in the address.
  history.replaceState(history.state, "", QR_LOGIN_PATH);
}

/** The stashed payload, without consuming it (React may render twice). */
export function peekQrFragment(): { kind: QrLoginKind; code: string } | null {
  return stashed;
}

export function clearQrFragment(): void {
  stashed = null;
}

/** Backup for observability: masks any `/qr#…` fragment inside a string. */
export function scrubQrFragment(value: string): string {
  return value.replace(/(\/qr)#[^\s"'&]*/g, "$1#[redacted]");
}
