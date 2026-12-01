import { isDesktopApp } from "./desktop-shell";
import { type DownloadPlatform, detectDownloadPlatform } from "./download-apps";
import { isNativeShell } from "./runtime-platform";

/** Which shell runs this page. Wire-visible: the value of the `app_surface` Sentry tag. */
export type AppSurface = "desktop-app" | "ios-app" | "android-app" | "web";

/** The Sentry tag every browser event and span carries, so app and web numbers split. */
export const APP_SURFACE_TAG = "app_surface";

interface AppSurfaceInput {
  desktopApp: boolean;
  nativeShell: boolean;
  devicePlatform: DownloadPlatform | null;
}

/**
 * The iOS and Android apps share one native shell handshake, so the device tells
 * them apart; anything else in that shell counts as iOS, the shell it shipped on.
 */
export function resolveAppSurface({ desktopApp, nativeShell, devicePlatform }: AppSurfaceInput): AppSurface {
  if (desktopApp) return "desktop-app";
  if (nativeShell) return devicePlatform === "android" ? "android-app" : "ios-app";
  return "web";
}

export function currentAppSurface(): AppSurface {
  return resolveAppSurface({
    desktopApp: isDesktopApp(),
    nativeShell: isNativeShell(),
    devicePlatform: detectDownloadPlatform(globalThis.navigator),
  });
}
