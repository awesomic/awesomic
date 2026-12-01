/**
 * Single source for the app-download catalog: which platform builds exist,
 * where they live, and which one matches the visitor's device. Consumed by
 * the /download marketing page and the in-app download dialog.
 */
import { instanceUiDefaults } from "./instance-ui-defaults";
import { APP_STORE_URL, GOOGLE_PLAY_URL } from "./mobile-store-links";

/** The desktop builds' download base (ToDesktop in Production); `null` when the instance ships none. */
export const TODESKTOP_DOWNLOAD_URL = instanceUiDefaults.desktopDownloadUrl;

function desktopHref(path: string): string | null {
  return TODESKTOP_DOWNLOAD_URL ? `${TODESKTOP_DOWNLOAD_URL}/${path}` : null;
}

function desktopLinks(links: readonly { label: string; path: string }[]): DownloadLink[] {
  return TODESKTOP_DOWNLOAD_URL
    ? links.map(({ label, path }) => ({ label, href: `${TODESKTOP_DOWNLOAD_URL}/${path}` }))
    : [];
}

export type DownloadPlatform = "ios" | "android" | "mac" | "windows" | "linux";
export type DownloadAppKind = "mobile" | "desktop";

export interface DownloadNavigatorValue {
  platform?: string;
  userAgent?: string;
  maxTouchPoints?: number;
}

export interface DownloadLink {
  label: string;
  href: string;
}

export interface DownloadApp {
  platform: DownloadPlatform;
  kind: DownloadAppKind;
  label: string;
  /** null while a platform has no public build yet (for example, an app still in store review). */
  href: string | null;
  /** What the primary link installs, when the platform has more than one build. */
  detail?: string;
  /** Primary button text; defaults to "Download". */
  cta?: string;
  /** Other latest-release installers for the same platform. */
  alternatives?: readonly DownloadLink[];
}

// ToDesktop's per-format URLs always resolve to the latest release. The bare
// `/mac` URL serves the Intel build, so Apple Silicon is linked explicitly.
export const DOWNLOAD_APPS: readonly DownloadApp[] = [
  { platform: "ios", kind: "mobile", label: "iOS", href: APP_STORE_URL },
  { platform: "android", kind: "mobile", label: "Android", href: GOOGLE_PLAY_URL },
  {
    platform: "mac",
    kind: "desktop",
    label: "macOS",
    href: desktopHref("mac/dmg/arm64"),
    detail: "Apple Silicon",
    alternatives: desktopLinks([{ label: "Intel", path: "mac/dmg/x64" }]),
  },
  {
    platform: "windows",
    kind: "desktop",
    label: "Windows",
    href: desktopHref("windows/nsis/x64"),
    detail: "x64",
  },
  {
    platform: "linux",
    kind: "desktop",
    label: "Linux",
    href: desktopHref("linux/appImage/x64"),
    detail: "AppImage",
    alternatives: desktopLinks([
      { label: ".deb", path: "linux/deb/x64" },
      { label: ".rpm", path: "linux/rpm/x64" },
    ]),
  },
];

export function detectDownloadPlatform(value: DownloadNavigatorValue | null | undefined): DownloadPlatform | null {
  if (!value) return null;
  const platform = value.platform ?? "";
  const userAgent = value.userAgent ?? "";

  if (/iPad|iPhone|iPod/i.test(userAgent)) return "ios";
  // iPadOS Safari masquerades as desktop macOS; touch support gives it away.
  if (platform === "MacIntel" && (value.maxTouchPoints ?? 0) > 1) return "ios";
  if (/Android/i.test(userAgent)) return "android";
  // ChromeOS exposes a Linux platform but cannot run the Linux desktop build.
  if (/CrOS/i.test(userAgent)) return null;
  if (/^Mac/i.test(platform)) return "mac";
  if (/^Win/i.test(platform)) return "windows";
  if (/^Linux/i.test(platform) || /X11; Linux/i.test(userAgent)) return "linux";
  return null;
}

/** DOWNLOAD_APPS grouped by device kind, with the visitor's platform first. */
export function orderDownloadApps(detected: DownloadPlatform | null): readonly DownloadApp[] {
  const preferredKind = DOWNLOAD_APPS.find((app) => app.platform === detected)?.kind ?? "desktop";
  return [...DOWNLOAD_APPS].sort((a, b) => {
    const groupOrder = Number(b.kind === preferredKind) - Number(a.kind === preferredKind);
    return groupOrder || Number(b.platform === detected) - Number(a.platform === detected);
  });
}

/** The public download page, which shows every platform. */
export const DOWNLOAD_PAGE_PATH = "/download";

/** Where to get the phone app for a platform: its store link, or the download page until it has one. */
export function mobileAppHref(platform: "ios" | "android"): string {
  return DOWNLOAD_APPS.find((app) => app.platform === platform)?.href ?? DOWNLOAD_PAGE_PATH;
}

/** Public path of the catalog JSON emitted by the Vite build (see vite.config.ts). */
export const DOWNLOAD_CATALOG_JSON_PATH = "/download.json";

/** The catalog as a stable public JSON payload for external sites and scripts. */
export function buildDownloadCatalogJson(): string {
  const apps = DOWNLOAD_APPS.map((app) => ({
    platform: app.platform,
    kind: app.kind,
    label: app.label,
    available: app.href !== null,
    href: app.href,
    detail: app.detail ?? null,
    cta: app.cta ?? "Download",
    alternatives: app.alternatives ?? [],
  }));
  return `${JSON.stringify({ apps }, null, 2)}\n`;
}
