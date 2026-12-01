import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import {
  nativeMessaging,
  notificationActionOrigin,
  notificationActionRoute,
  ONE_SIGNAL_NOTIFICATION_CLICK_EVENT,
} from "../../lib/native-push";
import { allowedHostOrigins, switchNativeHost } from "../../lib/native-qr-bridge";

export function normalizePushTaskRoute(
  value: unknown,
  origin = typeof window === "undefined" || !window.location ? "https://studio.invalid" : window.location.origin,
): string {
  if (typeof value !== "string") return "/tasks";
  // URL normalizes raw backslashes as path separators, so reject before parse.
  if (value.includes("\\")) return "/tasks";
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return "/tasks";
  }
  if (
    url.origin !== origin ||
    url.search ||
    url.hash ||
    (url.pathname !== "/tasks" && !url.pathname.startsWith("/tasks/"))
  )
    return "/tasks";
  if (url.pathname === "/tasks") return "/tasks";
  const encodedId = url.pathname.slice("/tasks/".length);
  if (!encodedId || encodedId.includes("/") || encodedId.includes("\\")) return "/tasks";
  try {
    const id = decodeURIComponent(encodedId);
    if (!id || id === "." || id === ".." || id.includes("/") || id.includes("\\")) return "/tasks";
  } catch {
    return "/tasks";
  }
  return `/tasks/${encodedId}`;
}

export function nativeNotificationTaskRoute(value: unknown): string {
  const route = notificationActionRoute(value);
  return route ? normalizePushTaskRoute(route) : "/tasks";
}

/**
 * A notification sent by another environment (Super while the app shows Studio)
 * opens there: the shell restarts on that allowlisted origin at the task route.
 * Null means "route in this app", including an unknown or unlisted origin.
 */
export function nativeNotificationHostSwitch(
  value: unknown,
  currentOrigin: string,
  allowedOrigins: readonly string[],
): { origin: string; path: string } | null {
  const origin = notificationActionOrigin(value);
  if (!origin || origin === currentOrigin || !allowedOrigins.includes(origin)) return null;
  const route = notificationActionRoute(value);
  return { origin, path: route ? normalizePushTaskRoute(route, origin) : "/tasks" };
}

/** Routes a native notification tap: on its own environment when that differs, else in-app. */
async function openNativeNotification(payload: unknown, navigateInApp: (route: string) => void): Promise<void> {
  const route = nativeNotificationTaskRoute(payload);
  const origin = notificationActionOrigin(payload);
  if (origin && origin !== window.location.origin) {
    const target = nativeNotificationHostSwitch(payload, window.location.origin, await allowedHostOrigins());
    if (target && (await switchNativeHost(target))) return;
  }
  navigateInApp(route);
}

/** Converts the classic worker's focused-client message into one safe SPA navigation. */
export function PushClickNavigation() {
  const navigate = useNavigate();
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!data || typeof data !== "object" || (data as { type?: unknown }).type !== "web-push-click") return;
      navigate(normalizePushTaskRoute((data as { route?: unknown }).route));
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);
    const plugin = nativeMessaging();
    let active = true;
    let handle: { remove: () => Promise<void> | void } | null = null;
    if (plugin) {
      let listenerResult: Promise<{ remove: () => Promise<void> | void }> | { remove: () => Promise<void> | void };
      try {
        listenerResult = plugin.addListener(ONE_SIGNAL_NOTIFICATION_CLICK_EVENT, (payload) => {
          void openNativeNotification(payload, (route) => {
            if (active) navigate(route);
          });
        });
      } catch {
        return () => {
          active = false;
          navigator.serviceWorker?.removeEventListener("message", onMessage);
        };
      }
      void Promise.resolve(listenerResult)
        .then((value) => {
          if (active) handle = value;
          else {
            void Promise.resolve()
              .then(() => value.remove())
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      if (handle)
        void Promise.resolve()
          .then(() => handle?.remove())
          .catch(() => {});
    };
  }, [navigate]);
  return null;
}
