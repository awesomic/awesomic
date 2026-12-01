import { instanceUiDefaults } from "./instance-ui-defaults";

/**
 * The QR sign-in payload: `https://<host>/qr#r.<code>` (a sign-in request shown by
 * a device that wants to sign in) or `https://<host>/qr#o.<code>` (an offer shown
 * by a signed-in device). The code is 32 random bytes in base64url.
 */
export type QrLoginKind = "request" | "offer";

export interface QrLoginPayload {
  origin: string;
  kind: QrLoginKind;
  code: string;
}

/**
 * The release hosts every build may sign in to, beyond the page's own origin (instance values:
 * a self-hosted build has none, so only its own origin is accepted).
 */
export const STUDIO_ORIGIN = instanceUiDefaults.studioOrigin;
export const SUPER_ORIGIN = instanceUiDefaults.internalOrigin;
export const RELEASE_QR_ORIGINS: readonly string[] = [STUDIO_ORIGIN, SUPER_ORIGIN].filter(
  (origin): origin is string => origin !== null,
);

export const QR_LOGIN_PATH = "/qr";
export const QR_APPROVE_PATH = "/qr/approve";

const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The local dev stack's host (`instance-ui-defaults.ts`): the only plain-http QR origin, on any port. */
export const LOCAL_QR_HOST = instanceUiDefaults.localDevHost;
const LOCAL_ORIGIN_PATTERN = /^http:\/\/([^/:]+):[1-9][0-9]{0,4}$/;
const KIND_BY_PREFIX: Readonly<Record<string, QrLoginKind>> = { r: "request", o: "offer" };

/** A bare `#r.<code>` / `#o.<code>` fragment, or null. */
export function parseQrFragment(hash: string): { kind: QrLoginKind; code: string } | null {
  const match = /^#([ro])\.(.+)$/.exec(hash);
  if (!match) return null;
  const kind = KIND_BY_PREFIX[match[1] ?? ""];
  const code = match[2] ?? "";
  return kind && CODE_PATTERN.test(code) ? { kind, code } : null;
}

/** The QR link for a code, on the origin the page is served from. */
export function buildQrLoginUrl(origin: string, kind: QrLoginKind, code: string): string {
  return `${origin}${QR_LOGIN_PATH}#${kind === "request" ? "r" : "o"}.${code}`;
}

function isLocalOrigin(origin: string): boolean {
  if (LOCAL_ORIGIN_PATTERN.exec(origin)?.[1] !== LOCAL_QR_HOST) return false;
  return Number(origin.slice(origin.lastIndexOf(":") + 1)) <= 65_535;
}

/**
 * Strictly reads a scanned value. Anything that is not exactly an Awesomic QR
 * sign-in link on one of `allowedOrigins` is refused: https only (plain http only
 * for the local `LOCAL_QR_HOST:<port>` stack), no user info, no query, path `/qr`.
 */
export function parseQrLoginPayload(value: string, allowedOrigins: readonly string[]): QrLoginPayload | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.pathname !== QR_LOGIN_PATH) return null;
  const origin = url.origin;
  const secure = url.protocol === "https:" && url.port === "";
  if (!secure && !isLocalOrigin(origin)) return null;
  if (!allowedOrigins.includes(origin)) return null;
  const fragment = parseQrFragment(url.hash);
  return fragment ? { origin, ...fragment } : null;
}

/** The environments a person can sign in to, named the way people say them. */
export function environmentName(origin: string): string {
  if (origin === STUDIO_ORIGIN) return "Studio";
  if (origin === SUPER_ORIGIN) return "Super";
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** The server's 2-digit match number, always shown and compared as two characters. */
export function formatQrNumber(value: number | string): string {
  return String(value).padStart(2, "0");
}

/** The 10-minute cap on automatically showing a fresh code after one expires. */
export const QR_RENEW_CAP_MS = 10 * 60 * 1000;
const FALLBACK_TTL_MS = 120 * 1000;

/**
 * A local deadline for a code: the server's expiry, read as a time-to-live so a
 * device clock that is off by minutes neither expires a fresh code nor keeps a
 * dead one alive. A TTL outside (0, 10 min] is not trusted and falls back to 2 min.
 */
export function localQrDeadline(expiresAtMs: number, now: number): number {
  const ttl = expiresAtMs - now;
  return now + (ttl > 0 && ttl <= QR_RENEW_CAP_MS ? ttl : FALLBACK_TTL_MS);
}

/** "1:42" — the time left on a code. */
export function formatCountdown(msLeft: number): string {
  const seconds = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** "12 s ago", "3 min ago" — how long a sign-in request has been waiting. */
export function formatRequestedAgo(createdAtMs: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - createdAtMs) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  return `${Math.floor(seconds / 60)} min ago`;
}

export interface EnvironmentOption {
  origin: string;
  label: string;
  current: boolean;
  /** The account this app is signed in to there, when it is. */
  email: string | null;
}

/**
 * The environments the app's switcher lists, or null when there is nothing to switch
 * between. A row is an environment this app is signed in to, plus the current one; the
 * switcher appears only with two or more, so someone signed in to one environment never
 * sees it. The default (Studio) comes first.
 */
export function environmentSwitchOptions(
  hosts: {
    current: string;
    default: string;
    accounts: readonly { origin: string; email: string }[];
  },
  options: { offerDefault?: boolean } = {},
): EnvironmentOption[] | null {
  const email = new Map(hosts.accounts.map((account) => [account.origin, account.email]));
  const signedIn = [...email.keys()];
  // `offerDefault`: a signed-out app away from Studio can always get back there.
  const origins = [...new Set([hosts.default, ...signedIn, hosts.current])].filter(
    (origin) => origin === hosts.current || email.has(origin) || (options.offerDefault && origin === hosts.default),
  );
  if (origins.length < 2) return null;
  return origins.map((origin) => ({
    origin,
    label: origin === SUPER_ORIGIN ? "Super · internal" : environmentName(origin),
    current: origin === hosts.current,
    email: email.get(origin) ?? null,
  }));
}
