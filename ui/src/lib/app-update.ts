import { uuid } from "../utils/uuid";

export const APP_BUILD_META_NAME = "awesomic-build-id";
export const APP_UPDATE_CHECK_PARAM = "__studio_update_check";
export const APP_UPDATE_NAVIGATION_PARAM = "__studio_build";
export const APP_UPDATE_RELOAD_COOLDOWN_MS = 60_000;

interface ReloadAttempt {
  buildId: string;
  attemptedAt: number;
}

interface AppUpdateCheckOptions {
  currentBuildId: string;
  pageUrl: string;
  fetchImpl?: typeof fetch;
  nonce?: string;
  parseHtml?: (html: string) => Document;
}

export interface AppUpdateChecker {
  check: () => Promise<string | null>;
}

export interface AppUpdateSafetyRegistry {
  canAutoReload: () => boolean;
  registerBlocker: () => () => void;
  registerSafeScope: () => () => void;
  subscribe: (listener: () => void) => () => void;
}

function normalizeBuildId(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

export function readAppBuildId(document: Document): string | null {
  return normalizeBuildId(document.querySelector(`meta[name="${APP_BUILD_META_NAME}"]`)?.getAttribute("content"));
}

export function buildAppUpdateCheckUrl(pageUrl: string, nonce: string = uuid()): string {
  const url = new URL("/index.html", pageUrl);
  url.searchParams.set(APP_UPDATE_CHECK_PARAM, nonce);
  return url.href;
}

export function buildAppUpdateNavigationUrl(pageUrl: string, targetBuildId: string): string {
  const url = new URL(pageUrl);
  url.searchParams.set(APP_UPDATE_NAVIGATION_PARAM, normalizeBuildId(targetBuildId) ?? "latest");
  return url.href;
}

export function readAppUpdateNavigationTarget(pageUrl: string): string | null {
  return normalizeBuildId(new URL(pageUrl).searchParams.get(APP_UPDATE_NAVIGATION_PARAM));
}

export function removeCompletedAppUpdateNavigationParam(pageUrl: string, currentBuildId: string): string | null {
  const url = new URL(pageUrl);
  if (readAppUpdateNavigationTarget(pageUrl) !== normalizeBuildId(currentBuildId)) return null;
  url.searchParams.delete(APP_UPDATE_NAVIGATION_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

export async function checkForAppUpdate({
  currentBuildId,
  pageUrl,
  fetchImpl = fetch,
  nonce,
  parseHtml = (html) => new DOMParser().parseFromString(html, "text/html"),
}: AppUpdateCheckOptions): Promise<string | null> {
  const runningBuildId = normalizeBuildId(currentBuildId);
  if (!runningBuildId) return null;

  try {
    const response = await fetchImpl(buildAppUpdateCheckUrl(pageUrl, nonce), {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "text/html" },
    });
    if (!response.ok) return null;
    const latestBuildId = readAppBuildId(parseHtml(await response.text()));
    return latestBuildId && latestBuildId !== runningBuildId ? latestBuildId : null;
  } catch {
    // Offline, captive portals, and transient deploy races must leave the
    // currently-running app usable. The next lifecycle signal retries.
    return null;
  }
}

export function createAppUpdateChecker(options: AppUpdateCheckOptions): AppUpdateChecker {
  let inFlight: Promise<string | null> | null = null;
  return {
    check() {
      if (inFlight) return inFlight;
      inFlight = checkForAppUpdate(options).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}

export function parseReloadAttempt(raw: string | null): ReloadAttempt | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ReloadAttempt>;
    const buildId = normalizeBuildId(parsed.buildId);
    if (!buildId || typeof parsed.attemptedAt !== "number" || !Number.isFinite(parsed.attemptedAt)) return null;
    return { buildId, attemptedAt: parsed.attemptedAt };
  } catch {
    return null;
  }
}

export function shouldSuppressReloadAttempt(
  raw: string | null,
  targetBuildId: string,
  now = Date.now(),
  cooldownMs = APP_UPDATE_RELOAD_COOLDOWN_MS,
): boolean {
  const attempt = parseReloadAttempt(raw);
  return Boolean(
    attempt && attempt.buildId === normalizeBuildId(targetBuildId) && now - attempt.attemptedAt < cooldownMs,
  );
}

export function serializeReloadAttempt(buildId: string, attemptedAt = Date.now()): string {
  return JSON.stringify({ buildId: normalizeBuildId(buildId) ?? "", attemptedAt });
}

export function createAppUpdateSafetyRegistry(): AppUpdateSafetyRegistry {
  const safeScopes = new Set<symbol>();
  const blockers = new Set<symbol>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const register = (set: Set<symbol>) => {
    const token = Symbol();
    set.add(token);
    notify();
    return () => {
      if (set.delete(token)) notify();
    };
  };

  return {
    canAutoReload: () => safeScopes.size > 0 && blockers.size === 0,
    registerBlocker: () => register(blockers),
    registerSafeScope: () => register(safeScopes),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const appUpdateSafetyRegistry = createAppUpdateSafetyRegistry();
