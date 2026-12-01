import { RELEASE_QR_ORIGINS } from "./qr-login-code";
import { NATIVE_SHELL_PLUGIN, nativePlugin } from "./runtime-platform";

/** Wire-visible AwesomicShell methods from mobile/BRIDGE-CONTRACT.md. */
export const NATIVE_SCAN_QR_METHOD = "scanQRCode";
export const NATIVE_GET_HOSTS_METHOD = "getHosts";
export const NATIVE_SWITCH_HOST_METHOD = "switchHost";
export const NATIVE_TAKE_PENDING_SCAN_METHOD = "takePendingScan";
export const NATIVE_SET_ACCOUNT_METHOD = "setAccount";
/** The `scanQRCode` rejection code for a closed scanner; every other failure (UNAVAILABLE) means no camera. */
export const NATIVE_SCAN_CANCELLED = "CANCELLED";

export interface NativeAccount {
  origin: string;
  email: string;
}

export interface NativeHosts {
  current: string;
  default: string;
  visited: string[];
  /** Environments this app is signed in to; empty on a shell built before accounts existed. */
  accounts: NativeAccount[];
}

export type NativeScanResult =
  | { status: "scanned"; value: string }
  | { status: "cancelled" }
  | { status: "unavailable" }
  | { status: "unsupported" };

type Method = (options?: Record<string, unknown>) => Promise<unknown>;

function shellMethod(name: string): Method | null {
  const plugin = nativePlugin(NATIVE_SHELL_PLUGIN, [name]);
  return plugin ? (plugin[name] as Method).bind(plugin) : null;
}

export function canScanQrCode(): boolean {
  return shellMethod(NATIVE_SCAN_QR_METHOD) !== null;
}

export function canSwitchHost(): boolean {
  return shellMethod(NATIVE_SWITCH_HOST_METHOD) !== null;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
}

/** Opens the native camera scanner. Any unknown failure reads as "unavailable". */
export async function scanNativeQrCode(): Promise<NativeScanResult> {
  const scan = shellMethod(NATIVE_SCAN_QR_METHOD);
  if (!scan) return { status: "unsupported" };
  try {
    const result = await scan();
    const value = result && typeof result === "object" ? (result as { value?: unknown }).value : undefined;
    return typeof value === "string" && value ? { status: "scanned", value } : { status: "unavailable" };
  } catch (error) {
    return errorCode(error) === NATIVE_SCAN_CANCELLED ? { status: "cancelled" } : { status: "unavailable" };
  }
}

function isOrigin(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\/[^/\s]+$/.test(value);
}

export function parseNativeHosts(value: unknown): NativeHosts | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { current?: unknown; default?: unknown; visited?: unknown; accounts?: unknown };
  if (!isOrigin(record.current) || !isOrigin(record.default) || !Array.isArray(record.visited)) return null;
  const accounts = Array.isArray(record.accounts) ? record.accounts.filter(isNativeAccount) : [];
  return { current: record.current, default: record.default, visited: record.visited.filter(isOrigin), accounts };
}

function isNativeAccount(value: unknown): value is NativeAccount {
  if (!value || typeof value !== "object") return false;
  const { origin, email } = value as { origin?: unknown; email?: unknown };
  return isOrigin(origin) && typeof email === "string" && email.includes("@");
}

/**
 * Tells the shell which account this environment is signed in to (null: signed out), so
 * the switcher can list only environments with a sign-in. The shell keys it by its own
 * host, never by anything the page says. A no-op on the web and older shells.
 */
export async function setNativeAccount(email: string | null): Promise<void> {
  const setAccount = shellMethod(NATIVE_SET_ACCOUNT_METHOD);
  if (!setAccount) return;
  try {
    await setAccount({ email });
  } catch {
    // Best effort: a refused write only hides the switcher.
  }
}

/** The shell's hosts, or null on the web, an older shell, or a malformed answer. */
export async function getNativeHosts(): Promise<NativeHosts | null> {
  const getHosts = shellMethod(NATIVE_GET_HOSTS_METHOD);
  if (!getHosts) return null;
  try {
    return parseNativeHosts(await getHosts());
  } catch {
    return null;
  }
}

export interface SwitchHostOptions {
  origin: string;
  /** A scanned QR value the app routes once it restarts on `origin`. */
  pendingScan?: string;
  /** An in-app path (starting with one "/") the app opens on `origin`. */
  path?: string;
}

/** Restarts the app on another allowlisted host. Resolves false when the shell refused. */
export async function switchNativeHost({ origin, pendingScan, path }: SwitchHostOptions): Promise<boolean> {
  const switchHost = shellMethod(NATIVE_SWITCH_HOST_METHOD);
  if (!switchHost) return false;
  if (path !== undefined && (!path.startsWith("/") || path.startsWith("//"))) return false;
  try {
    await switchHost({ origin, ...(pendingScan ? { pendingScan } : {}), ...(path ? { path } : {}) });
    return true;
  } catch {
    return false;
  }
}

/**
 * The hosts a scanned code or a notification may move the app to: the release
 * hosts, this one, and whatever the shell already knows (its default and the
 * hosts it has visited — a local build's dev stack). The shell re-checks
 * its own allowlist on every switch; this list only decides what we ask for.
 */
export async function allowedHostOrigins(currentOrigin: string = window.location.origin): Promise<string[]> {
  const hosts = await getNativeHosts();
  const origins = [...RELEASE_QR_ORIGINS, currentOrigin, ...(hosts ? [hosts.default, ...hosts.visited] : [])];
  return [...new Set(origins)];
}

/** The one-shot scan carried across a host switch, if any. */
export async function takeNativePendingScan(): Promise<string | null> {
  const take = shellMethod(NATIVE_TAKE_PENDING_SCAN_METHOD);
  if (!take) return null;
  try {
    const result = await take();
    const value = result && typeof result === "object" ? (result as { value?: unknown }).value : null;
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}
