import type { ChatActivityNotification } from "./chat-activity-notifications";
import { isDesktopApp } from "./desktop-shell";
import type { PushAvailability } from "./push-subscription";

export const DESKTOP_NATIVE_NOTIFICATION_TITLE = "Awesomic";
export const DESKTOP_NATIVE_NOTIFICATION_HIDDEN_BODY = "A followed task updated";
const DESKTOP_NATIVE_NOTIFICATION_TAG_PREFIX = "studio-desktop:";

const openDesktopNotifications = new Set<Notification>();

export function taskNotificationPlatform(nativeShell: boolean, desktopApp: boolean): "native" | "desktop" | "browser" {
  if (nativeShell) return "native";
  if (desktopApp) return "desktop";
  return "browser";
}

/**
 * A phone gets no in-app toast: it covers the page header for seconds, a
 * running chat re-fires it on every message, and Recents already shows the
 * same activity live. Phones are reached by OS push when the app is closed.
 */
export function backgroundChatNotificationKind(
  desktopApp: boolean,
  optedIn: boolean,
  phone: boolean,
): "desktop-native" | "toast" | "none" {
  if (desktopApp && optedIn) return "desktop-native";
  return phone ? "none" : "toast";
}

export function shouldRefreshDesktopTaskActivity(desktopApp: boolean): boolean {
  return desktopApp;
}

export function desktopTaskRoute(taskId: string): string {
  if (!taskId || taskId.includes("/") || taskId.includes("\\") || taskId === "." || taskId === "..") {
    return "/tasks";
  }
  try {
    const encoded = encodeURIComponent(taskId);
    const decoded = decodeURIComponent(encoded);
    if (!decoded || decoded.includes("/") || decoded.includes("\\")) return "/tasks";
    return `/tasks/${encoded}`;
  } catch {
    return "/tasks";
  }
}

export function getDesktopNativeNotificationAvailability(optedIn: boolean): PushAvailability {
  if (!isDesktopApp()) return "unsupported";
  if (typeof Notification === "undefined") return "unavailable";
  if (Notification.permission === "denied") return "denied";
  return optedIn && Notification.permission === "granted" ? "subscribed" : "available";
}

export async function enableDesktopNativeNotifications(): Promise<void> {
  if (!isDesktopApp()) throw new Error("Desktop notifications are only available in the packaged app.");
  if (typeof Notification === "undefined") throw new Error("Desktop notifications are unavailable right now.");
  const permission =
    Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  if (permission === "denied") {
    throw new Error("Notification permission is denied. Change it in your system settings to opt in.");
  }
  if (permission !== "granted") {
    throw new Error("Desktop notifications are unavailable right now.");
  }
}

export function closeDesktopTaskNotifications(): void {
  for (const notification of openDesktopNotifications) {
    try {
      notification.close();
    } catch {
      // Closing a already-dismissed system notification is best effort.
    }
  }
  openDesktopNotifications.clear();
}

export function showDesktopTaskNotification(
  userId: string,
  hidePreview: boolean,
  notification: ChatActivityNotification,
  onOpen: () => void,
): boolean {
  if (!isDesktopApp() || typeof Notification === "undefined" || Notification.permission !== "granted") return false;
  const route = desktopTaskRoute(notification.taskId);
  if (route === "/tasks") return false;
  const native = new Notification(DESKTOP_NATIVE_NOTIFICATION_TITLE, {
    body: hidePreview ? DESKTOP_NATIVE_NOTIFICATION_HIDDEN_BODY : notification.title,
    tag: `${DESKTOP_NATIVE_NOTIFICATION_TAG_PREFIX}${userId}:${notification.taskId}`,
  });
  native.onclick = () => {
    native.close();
    onOpen();
  };
  native.onclose = () => {
    openDesktopNotifications.delete(native);
  };
  openDesktopNotifications.add(native);
  return true;
}
