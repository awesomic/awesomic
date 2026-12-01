import { deletePushSubscription, getPushConfig, savePushSubscription } from "../api/push-subscriptions";
import { isDesktopApp } from "./desktop-shell";

export type PushAvailability = "unsupported" | "denied" | "unavailable" | "available" | "subscribed";

export function shouldReconcilePushSubscription(
  userId: string | undefined,
  ownerUserId: string | null,
  accessGeneration: number,
  reconciledGeneration: number | null,
): boolean {
  return Boolean(userId && ownerUserId === userId && reconciledGeneration !== accessGeneration);
}

/** Logout never lets best-effort browser cleanup delay the auth-session close. */
export async function cleanupPushBeforeLogout(
  cleanup: () => Promise<unknown>,
  logout: () => Promise<void>,
): Promise<void> {
  await cleanup().catch(() => {});
  await logout();
}

export interface BrowserPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

function browserSupportsPush(): boolean {
  return (
    typeof window !== "undefined" &&
    !isDesktopApp() &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function decodeApplicationServerKey(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    if (bytes.length !== 65 || bytes[0] !== 0x04) return null;
    const canonical = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    return canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

/** Browser import rejects off-curve points; never register the SW before this passes. */
export async function validateApplicationServerKey(value: string): Promise<Uint8Array | null> {
  const bytes = decodeApplicationServerKey(value);
  if (!bytes || !globalThis.crypto?.subtle) return null;
  try {
    await crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, { name: "ECDH", namedCurve: "P-256" }, false, []);
    return bytes;
  } catch {
    return null;
  }
}

export function normalizePushRoute(route: unknown, origin = globalThis.location?.origin ?? "http://localhost"): string {
  const fallback = "/tasks";
  if (typeof route !== "string") return fallback;
  try {
    // URL accepts malformed percent escapes as a pathname; reject them before
    // retaining the route for notification-click navigation.
    decodeURIComponent(route);
    const parsed = new URL(route, origin);
    return parsed.origin === origin ? `${parsed.pathname}${parsed.search}${parsed.hash}` : fallback;
  } catch {
    return fallback;
  }
}

function subscriptionPayload(
  subscription: PushSubscription,
  hidePreview: boolean,
): (BrowserPushSubscription & { hidePreview: boolean; userAgent?: string }) | null {
  const json = subscription.toJSON();
  const endpoint = json.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") return null;
  return {
    endpoint,
    keys: { p256dh, auth },
    hidePreview,
    ...(navigator.userAgent ? { userAgent: navigator.userAgent } : {}),
  };
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!browserSupportsPush()) return null;
  await navigator.serviceWorker.register("/sw.js");
  // A newly registered worker may still be installing. PushManager rejects a
  // first-use subscribe until the registration has an active worker.
  return navigator.serviceWorker.ready;
}

async function existingRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (!browserSupportsPush()) return undefined;
  return navigator.serviceWorker.getRegistration("/sw.js");
}

export async function getPushAvailability(): Promise<PushAvailability> {
  if (!browserSupportsPush()) return "unsupported";
  try {
    // Settings is an availability read, never an opt-in path. Check the
    // fail-closed server contract before touching an existing worker.
    const config = await getPushConfig();
    if (
      !config.enabled ||
      !config.applicationServerKey ||
      !(await validateApplicationServerKey(config.applicationServerKey))
    )
      return "unavailable";
    if (Notification.permission === "denied") return "denied";
    const worker = await existingRegistration();
    if (!worker) return "available";
    return (await worker.pushManager.getSubscription()) ? "subscribed" : "available";
  } catch {
    return "unavailable";
  }
}

/** Direct-user-gesture path: config -> classic SW -> browser subscribe -> server bind. */
export async function subscribeToPush(hidePreview: boolean): Promise<void> {
  if (!browserSupportsPush()) throw new Error("Push notifications are not supported by this browser.");
  if (Notification.permission === "denied") throw new Error("Browser notification permission is denied.");
  const config = await getPushConfig();
  const applicationServerKey =
    config.enabled && config.applicationServerKey
      ? await validateApplicationServerKey(config.applicationServerKey)
      : null;
  if (!applicationServerKey) throw new Error("Push notifications are unavailable right now.");
  const worker = await registration();
  if (!worker) throw new Error("Push notifications are not supported by this browser.");
  const subscription = await worker.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: applicationServerKey.buffer as ArrayBuffer,
  });
  const payload = subscriptionPayload(subscription, hidePreview);
  if (!payload) throw new Error("The browser returned an invalid push subscription.");
  await savePushSubscription(payload);
}

/** Never calls subscribe or triggers permission; one idempotent bind per auth generation is owned by the caller. */
export async function reconcilePushSubscription(hidePreview: boolean): Promise<void> {
  if (!browserSupportsPush() || Notification.permission === "denied") return;
  const worker = await existingRegistration();
  const subscription = await worker?.pushManager.getSubscription();
  if (!subscription) return;
  const config = await getPushConfig();
  if (
    !config.enabled ||
    !config.applicationServerKey ||
    !(await validateApplicationServerKey(config.applicationServerKey))
  )
    return;
  const payload = subscriptionPayload(subscription, hidePreview);
  if (payload) await savePushSubscription(payload);
}

export interface PushRetirementOptions {
  preserveClientOnServerFailure?: boolean;
}

/** Retire the server binding first, then remove the browser subscription unless recovery explicitly needs it. */
export async function unsubscribeFromPush(
  options: PushRetirementOptions = {},
): Promise<{ serverDeleted: boolean; browserUnsubscribed: boolean }> {
  if (!browserSupportsPush()) return { serverDeleted: true, browserUnsubscribed: true };
  const worker = await existingRegistration();
  const subscription = await worker?.pushManager.getSubscription();
  if (!subscription) return { serverDeleted: true, browserUnsubscribed: true };
  let serverDeleted = true;
  try {
    await deletePushSubscription(subscription.endpoint);
  } catch {
    serverDeleted = false;
  }
  if (!serverDeleted && options.preserveClientOnServerFailure) {
    return { serverDeleted: false, browserUnsubscribed: false };
  }
  const browserUnsubscribed = await subscription.unsubscribe().catch(() => false);
  return { serverDeleted, browserUnsubscribed };
}
