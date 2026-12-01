import { afterEach, describe, expect, test } from "bun:test";
import {
  backgroundChatNotificationKind,
  closeDesktopTaskNotifications,
  DESKTOP_NATIVE_NOTIFICATION_HIDDEN_BODY,
  DESKTOP_NATIVE_NOTIFICATION_TITLE,
  desktopTaskRoute,
  enableDesktopNativeNotifications,
  getDesktopNativeNotificationAvailability,
  shouldRefreshDesktopTaskActivity,
  showDesktopTaskNotification,
  taskNotificationPlatform,
} from "../desktop-native-notifications";

const originalNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete (globalThis as Record<string, unknown>)[name];
}

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermissionImpl: () => Promise<NotificationPermission> = async () => FakeNotification.permission;
  static instances: FakeNotification[] = [];
  title: string;
  options: NotificationOptions;
  onclick: ((this: Notification, ev: Event) => unknown) | null = null;
  onclose: ((this: Notification, ev: Event) => unknown) | null = null;
  closed = false;

  static requestPermission(): Promise<NotificationPermission> {
    return FakeNotification.requestPermissionImpl();
  }

  constructor(title: string, options: NotificationOptions = {}) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.onclose?.(new Event("close"));
  }
}

function installDesktop(permission: NotificationPermission = "granted"): void {
  FakeNotification.permission = permission;
  FakeNotification.requestPermissionImpl = async () => FakeNotification.permission;
  FakeNotification.instances = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { todesktop: {} },
  });
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    value: FakeNotification,
  });
}

afterEach(() => {
  closeDesktopTaskNotifications();
  restoreGlobal("window", originalWindow);
  restoreGlobal("Notification", originalNotification);
});

describe("desktop native notifications", () => {
  test("keeps native shells, ToDesktop, and ordinary browser on separate platforms", () => {
    expect(taskNotificationPlatform(true, true)).toBe("native");
    expect(taskNotificationPlatform(true, false)).toBe("native");
    expect(taskNotificationPlatform(false, true)).toBe("desktop");
    expect(taskNotificationPlatform(false, false)).toBe("browser");
  });

  test("uses native OS notifications only for an opted-in packaged app", () => {
    expect(backgroundChatNotificationKind(true, true, false)).toBe("desktop-native");
    expect(backgroundChatNotificationKind(true, false, false)).toBe("toast");
    expect(backgroundChatNotificationKind(false, true, false)).toBe("toast");
  });

  test("shows no in-app toast on a phone", () => {
    expect(backgroundChatNotificationKind(false, false, true)).toBe("none");
    expect(backgroundChatNotificationKind(false, true, true)).toBe("none");
  });

  test("keeps polling task activity only for a packaged app", () => {
    expect(shouldRefreshDesktopTaskActivity(true)).toBe(true);
    expect(shouldRefreshDesktopTaskActivity(false)).toBe(false);
  });

  test("opens only an exact same-origin task route", () => {
    expect(desktopTaskRoute("task-1")).toBe("/tasks/task-1");
    expect(desktopTaskRoute("../evil")).toBe("/tasks");
    expect(desktopTaskRoute("a/b")).toBe("/tasks");
    expect(desktopTaskRoute("")).toBe("/tasks");
  });

  test("treats ToDesktop availability as subscribed only after opt-in", () => {
    installDesktop();
    expect(getDesktopNativeNotificationAvailability(false)).toBe("available");
    expect(getDesktopNativeNotificationAvailability(true)).toBe("subscribed");
  });

  test("does not claim browser Web Push support from a packaged app", () => {
    const win = globalThis.window as { todesktop?: unknown } | undefined;
    if (win && "todesktop" in win) delete win.todesktop;
    expect(getDesktopNativeNotificationAvailability(true)).toBe("unsupported");
  });

  test("shows a tagged native notification and opens the exact task on click", () => {
    installDesktop();
    let opened = false;
    expect(
      showDesktopTaskNotification("user-1", false, { taskId: "task-9", title: "Logo refresh", activityAt: "t" }, () => {
        opened = true;
      }),
    ).toBe(true);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0]?.title).toBe(DESKTOP_NATIVE_NOTIFICATION_TITLE);
    expect(FakeNotification.instances[0]?.options.body).toBe("Logo refresh");
    expect(FakeNotification.instances[0]?.options.tag).toBe("studio-desktop:user-1:task-9");
    FakeNotification.instances[0]?.onclick?.(new Event("click"));
    expect(opened).toBe(true);
    expect(FakeNotification.instances[0]?.closed).toBe(true);
  });

  test("hides the task title when preview privacy is on", () => {
    installDesktop();
    showDesktopTaskNotification("user-1", true, { taskId: "task-9", title: "Secret", activityAt: "t" }, () => {});
    expect(FakeNotification.instances[0]?.options.body).toBe(DESKTOP_NATIVE_NOTIFICATION_HIDDEN_BODY);
  });

  test("logout closes leftover notifications for the previous account", () => {
    installDesktop();
    showDesktopTaskNotification(
      "user-1",
      false,
      { taskId: "task-9", title: "Logo refresh", activityAt: "t" },
      () => {},
    );
    closeDesktopTaskNotifications();
    expect(FakeNotification.instances[0]?.closed).toBe(true);
  });

  test("enable fails closed when the packaged app denied permission", async () => {
    installDesktop("denied");
    await expect(enableDesktopNativeNotifications()).rejects.toThrow(/denied/);
    expect(getDesktopNativeNotificationAvailability(false)).toBe("denied");
  });

  test("explicit opt-in requests permission when it is still default", async () => {
    installDesktop("default");
    FakeNotification.requestPermissionImpl = async () => {
      FakeNotification.permission = "granted";
      return "granted";
    };
    expect(getDesktopNativeNotificationAvailability(true)).toBe("available");
    await expect(enableDesktopNativeNotifications()).resolves.toBeUndefined();
    expect(getDesktopNativeNotificationAvailability(true)).toBe("subscribed");
    expect(
      showDesktopTaskNotification(
        "user-1",
        false,
        { taskId: "task-9", title: "Logo refresh", activityAt: "t" },
        () => {},
      ),
    ).toBe(true);
  });

  test("does not construct a notification before permission is granted", () => {
    installDesktop("default");
    expect(
      showDesktopTaskNotification(
        "user-1",
        false,
        { taskId: "task-9", title: "Logo refresh", activityAt: "t" },
        () => {},
      ),
    ).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });
});
