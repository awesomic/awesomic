/**
 * Pure view-model + poll-cadence helpers for the project Server tab's running-app
 * card. Kept out of the component so they are unit-tested (the component stays a
 * thin presentational shell — see runtime-server-app.test.ts).
 */

import type { RuntimeServerApp, RuntimeServerStatus } from "../api/runtime-servers";
import { RUNTIME_TRANSITIONAL_STATUSES } from "../api/runtime-servers";
import { instanceUiDefaults } from "./instance-ui-defaults";

/** `.<sites base domain>`: a public URL under it is a disposable app link; `null` = this instance has none. */
const DISPOSABLE_APP_HOST_SUFFIX = instanceUiDefaults.sitesBaseDomain ? `.${instanceUiDefaults.sitesBaseDomain}` : null;

export type ServerAppTone = "success" | "warning" | "muted";

export const RUNTIME_LIST_TIMEOUT_MESSAGE = "Timed out loading the server status. The machine may be unreachable.";
export const RUNTIME_LIST_ERROR_FALLBACK = "Could not load runtime servers";

export interface ServerAppView {
  label: string;
  tone: ServerAppTone;
  /** Show an "Open app" affordance (app running AND an actionable route exists). */
  canOpen: boolean;
}

export interface ServerAppPublicLink {
  /** Public URL that may be shown/opened. Stale disposable URLs fail closed. */
  url: string | null;
  /** Copy is intentionally limited to the current disposable generation. */
  canCopy: boolean;
  /** Drives the disposable-lifetime disclosure without changing legacy URL UX. */
  isDisposable: boolean;
}

export function isRawVercelRoute(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "vercel.run" || hostname.endsWith(".vercel.run");
  } catch {
    return false;
  }
}

export function resolveServerAppPublicLink(
  app: Pick<RuntimeServerApp, "publicUrl" | "publicState"> | null | undefined,
): ServerAppPublicLink {
  const publicUrl = app?.publicUrl ?? null;
  if (!publicUrl) return { url: null, canCopy: false, isDisposable: false };

  let isDisposable: boolean;
  try {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { url: null, canCopy: false, isDisposable: false };
    }
    const hostname = parsed.hostname.toLowerCase();
    if (isRawVercelRoute(publicUrl)) {
      return { url: null, canCopy: false, isDisposable: false };
    }
    isDisposable = DISPOSABLE_APP_HOST_SUFFIX !== null && hostname.endsWith(DISPOSABLE_APP_HOST_SUFFIX);
  } catch {
    return { url: null, canCopy: false, isDisposable: false };
  }

  if (!isDisposable) return { url: publicUrl, canCopy: false, isDisposable: false };
  const live = app?.publicState === "live";
  return { url: live ? publicUrl : null, canCopy: live, isDisposable: true };
}

export function describeServerApp(app: RuntimeServerApp | null | undefined): ServerAppView {
  if (!app) return { label: "No app running", tone: "muted", canOpen: false };
  const publicLink = resolveServerAppPublicLink(app);
  const previewUrl = isRawVercelRoute(app.previewUrl) ? null : app.previewUrl;
  const hasActionableRoute = Boolean(publicLink.url ?? (!publicLink.isDisposable ? previewUrl : null));
  if (app.running && app.degraded) {
    return { label: "Running (runner unreachable)", tone: "warning", canOpen: hasActionableRoute };
  }
  if (app.running) return { label: "Running", tone: "success", canOpen: hasActionableRoute };
  return { label: "Stopped", tone: "muted", canOpen: false };
}

export function describeServerListError(err: unknown): string {
  if (err instanceof DOMException && err.name === "AbortError") return RUNTIME_LIST_TIMEOUT_MESSAGE;
  return err instanceof Error ? err.message : RUNTIME_LIST_ERROR_FALLBACK;
}

// Fast cadence while a server row is mid-transition (checkout → provision → …).
export const RUNTIME_STATUS_POLL_MS = 2_000;
// While the app is up, keep the (1h-TTL) preview URL fresh without hammering.
export const RUNTIME_APP_RUNNING_POLL_MS = 10_000;
// A settled `active` server with no running app still polls slowly so a teammate
// sees an app another member just started (without a manual refresh).
export const RUNTIME_ACTIVE_IDLE_POLL_MS = 15_000;

/**
 * How often the project Server tab should re-fetch, or null to stop polling.
 * `appRunning` only matters once the server itself is `active`.
 */
export function resolveRuntimePollMs(status: RuntimeServerStatus | null, appRunning: boolean): number | null {
  if (status && RUNTIME_TRANSITIONAL_STATUSES.includes(status)) return RUNTIME_STATUS_POLL_MS;
  if (status === "active") return appRunning ? RUNTIME_APP_RUNNING_POLL_MS : RUNTIME_ACTIVE_IDLE_POLL_MS;
  return null;
}
