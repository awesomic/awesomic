import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const pushSubscription = await import("../../../lib/push-subscription");
const { STORAGE_KEYS } = await import("../../../lib/storage-keys");
const { rememberPushDeviceOwner } = await import("../../../lib/push-device-owner");
const nativePush = await import("../../../lib/native-push");
const { useTaskNotificationFollowing } = await import("../../../hooks/use-task-notification-following");
const { useAuthStore } = await import("../../../stores/auth-store");
const { useUserPreferencesStore } = await import("../../../stores/user-preferences-store");
const { PushSubscriptionLifecycle } = await import("../PushSubscriptionLifecycle");
const { TaskPushPrompt } = await import("../TaskPushPrompt");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
let promptFollowing = false;
let promptSave: (taskId: string, following: boolean) => Promise<{ following: boolean }> = async (
  _taskId,
  following,
) => ({ following });
const originalNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
const originalFetch = globalThis.fetch;
const TEST_ONE_SIGNAL_SUBSCRIPTION_ID = "11111111-1111-4111-8111-111111111111";

function clearNativePlatform(target: Window): void {
  delete (target as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (target as Window & { Capacitor?: unknown }).Capacitor;
  delete (target as Window & { todesktop?: unknown }).todesktop;
}

function user(id: string) {
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role: "user" as const,
    avatarUrl: null,
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

async function waitUntil(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for test state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function rawOneSignalPlugin(plugin: Record<string, unknown>): Record<string, unknown> {
  let eventToken: string | null = null;
  const call = (name: string, ...args: unknown[]) =>
    (plugin[name] as ((...values: unknown[]) => unknown) | undefined)?.(...args);
  const permission = async () => {
    const result = (await call("checkPermissions")) as { receive?: unknown } | undefined;
    return result?.receive === "granted";
  };
  return {
    setConsentRequired: async () => {},
    initialize: async () => {},
    setConsentGiven: async () => {
      await call("grantConsent");
    },
    getPermission: async () => ({ permission: await permission() }),
    canRequestPermission: async () => ({
      canRequest: ((await call("checkPermissions")) as { receive?: unknown } | undefined)?.receive === "prompt",
    }),
    requestPermission: async () => ({
      permission: ((await call("requestPermissions")) as { receive?: unknown } | undefined)?.receive === "granted",
    }),
    getPushSubscriptionId: async () => ({ id: TEST_ONE_SIGNAL_SUBSCRIPTION_ID }),
    getPushSubscriptionToken: async () => {
      if (eventToken) return { token: eventToken };
      const result = (await call("getToken")) as { token?: unknown } | undefined;
      return { token: result?.token ?? null };
    },
    getPushSubscriptionOptedIn: async () => ({ optedIn: await permission() }),
    optInPushSubscription: async () => {},
    optOutPushSubscription: async () => {
      await call("deleteToken");
    },
    addListener: (event: string, callback: (payload: unknown) => void) => {
      if (event !== "pushSubscriptionChange") return { remove() {} };
      return call("addListener", "subscriptionReady", (payload: unknown) => {
        const token = payload && typeof payload === "object" ? (payload as { token?: unknown }).token : null;
        eventToken = typeof token === "string" ? token : null;
        callback({
          previous: { optedIn: true },
          current: { id: TEST_ONE_SIGNAL_SUBSCRIPTION_ID, token: eventToken, optedIn: true },
        });
      });
    },
  };
}

async function mount(count = 1, plugin?: Record<string, unknown>): Promise<void> {
  const { document, window } = parseHTML("<!doctype html><div id='root'></div>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  clearNativePlatform(window);
  if (plugin)
    Object.assign(window, {
      __AWESOMIC_SHELL__: {
        version: 1,
        plugins: [
          { name: "AwesomicShell", version: 1 },
          { name: "OneSignalCapacitor", version: 1 },
        ],
      },
      Capacitor: { Plugins: { OneSignalCapacitor: rawOneSignalPlugin(plugin) } },
    });
  container = document.getElementById("root") as unknown as HTMLElement;
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  await act(async () => {
    root?.render(
      count === 2 ? (
        [<PushSubscriptionLifecycle key="tab-a" />, <PushSubscriptionLifecycle key="tab-b" />]
      ) : (
        <PushSubscriptionLifecycle />
      ),
    );
    await Promise.resolve();
  });
}

function PromptHarness({ running, taskId }: { running: boolean; taskId: string }) {
  const controller = useTaskNotificationFollowing({
    taskId,
    following: promptFollowing,
    identityKey: `${useAuthStore.getState().user?.id ?? "anonymous"}:${useAuthStore.getState().accessGeneration}`,
    save: promptSave,
  });
  return <TaskPushPrompt running={running} controller={controller} />;
}

async function renderPrompt(running: boolean, taskId: string): Promise<void> {
  if (!root) await mount(0);
  await act(async () => {
    root?.render(<PromptHarness running={running} taskId={taskId} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A phone that was never asked: the OS dialog runs on Enable, so the bar is a first-time ask. */
function firstTimeNativePermission() {
  let receive: "prompt" | "granted" = "prompt";
  return {
    checkPermissions: async () => ({ receive }),
    requestPermissions: async () => {
      receive = "granted";
      return { receive };
    },
  };
}

function promptVisible(): boolean {
  return container?.querySelector('[aria-label="Task notification prompt"]') != null;
}

function promptButton(label: string): HTMLElement {
  const button = [...(container?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label);
  if (!button) throw new Error(`missing prompt button ${label}`);
  return button as unknown as HTMLElement;
}

beforeEach(() => {
  nativePush.resetNativePushCoordinatorsForTest();
  useAuthStore.setState({ user: null, token: null, accessGeneration: 0, isLoading: false, isImpersonating: false });
  useUserPreferencesStore.setState({ pushPreferencesByUserId: {} });
  promptFollowing = false;
  promptSave = async (_taskId, following) => ({ following });
  globalThis.fetch = mock(async () => new Response(null, { status: 204 })) as typeof fetch;
  globalThis.localStorage.removeItem(STORAGE_KEYS.taskPushPromptAnswers);
  globalThis.localStorage.removeItem(STORAGE_KEYS.pushDeviceOwner);
  spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("available");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container = null;
  if (originalNotification) Object.defineProperty(globalThis, "Notification", originalNotification);
  else delete (globalThis as { Notification?: unknown }).Notification;
  clearNativePlatform(window);
  globalThis.fetch = originalFetch;
  nativePush.resetNativePushCoordinatorsForTest();
  mock.restore();
});

describe("PushSubscriptionLifecycle", () => {
  test("reconciles once per access generation in each tab, preserves same-user generations, and never rebinds another account", async () => {
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockResolvedValue();
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: true, optedIn: true } } });
    await mount(2);
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledWith(true);

    await act(async () => {
      useAuthStore.setState({ accessGeneration: 2 });
      await Promise.resolve();
    });
    expect(reconcile).toHaveBeenCalledTimes(4);

    await act(async () => {
      useAuthStore.setState({ user: user("user-b"), token: "b", accessGeneration: 3 });
      await Promise.resolve();
    });
    expect(reconcile).toHaveBeenCalledTimes(4);

    await act(async () => {
      useUserPreferencesStore.getState().setPushHidePreview("user-b", false);
      useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-b");
      await Promise.resolve();
    });
    expect(reconcile).toHaveBeenCalledTimes(6);
    expect(reconcile).toHaveBeenLastCalledWith(false);
  });

  test("consumes a failed reconciliation for that generation and retries only after a new generation", async () => {
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockRejectedValue(new Error("offline"));
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } } });
    await mount();
    expect(reconcile).toHaveBeenCalledTimes(1);

    await act(async () => {
      useAuthStore.setState({ accessGeneration: 2 });
      await Promise.resolve();
    });
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  test("grants OneSignal consent when the authenticated user has a persisted Studio opt-in", async () => {
    const grantConsent = mock(() => {});
    const plugin = {
      grantConsent,
      checkPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "native-token" }),
      addListener: () => ({ remove() {} }),
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } },
    });

    await mount(1, plugin);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(grantConsent).toHaveBeenCalledTimes(1);
  });

  test("does not grant OneSignal consent without a persisted Studio opt-in", async () => {
    const grantConsent = mock(() => {});
    const plugin = {
      grantConsent,
      checkPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "native-token" }),
      addListener: () => ({ remove() {} }),
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });

    await mount(1, plugin);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(grantConsent).not.toHaveBeenCalled();
  });

  test("does not resurrect account A's hidden run after a task/account identity switch", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));

    await act(async () => {
      useAuthStore.setState({ user: user("user-b"), token: "b", accessGeneration: 2 });
      await Promise.resolve();
    });
    await renderPrompt(false, "task-b");
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));

    expect(container?.querySelector('[aria-label="Task notification prompt"]')).toBeNull();
  });

  test("invalidates an in-flight native prompt operation on an account switch", async () => {
    let tokenReads = 0;
    let rejectToken: ((reason?: unknown) => void) | undefined;
    const plugin = {
      ...firstTimeNativePermission(),
      getToken: () => {
        tokenReads += 1;
        return tokenReads === 1
          ? Promise.resolve({ token: "" })
          : new Promise<{ token: string }>((_resolve, reject) => {
              rejectToken = reject;
            });
      },
      deleteToken: async () => {},
      addListener: () => ({ remove: () => {} }),
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await mount(1, plugin);
    await renderPrompt(true, "task-a");
    await act(async () => {
      await Promise.resolve();
      window.dispatchEvent(new window.Event("blur"));
    });
    const enable = [...(container?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Enable notifications",
    );
    if (!enable) throw new Error("missing native prompt action");
    await act(async () => enable.dispatchEvent(new window.Event("click", { bubbles: true })));
    await act(async () => {
      useAuthStore.setState({ user: user("user-b"), token: "b", accessGeneration: 2 });
      await Promise.resolve();
    });
    rejectToken?.(new Error("token failed"));
    await act(async () => await Promise.resolve());
    expect(container?.querySelector('[aria-label="Task notification prompt"]')).toBeNull();
    expect(container?.querySelector('[role="alert"]')).toBeNull();
  });

  test("never asks a user who already opted in on this device", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } },
    });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));

    expect(promptVisible()).toBe(false);
    expect(pushSubscription.getPushAvailability).not.toHaveBeenCalled();
  });

  test("keeps first native opt-in current while the preference refreshes availability", async () => {
    const plugin = {
      ...firstTimeNativePermission(),
      getToken: async () => ({ token: "first-token" }),
      deleteToken: async () => {},
      addListener: () => ({ remove: () => {} }),
    };
    const followed: boolean[] = [];
    promptSave = async (_taskId, following) => {
      followed.push(following);
      return { following };
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await mount(1, plugin);
    await renderPrompt(true, "task-a");
    await act(async () => {
      await Promise.resolve();
      window.dispatchEvent(new window.Event("blur"));
    });
    const enable = [...(container?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Enable notifications",
    );
    if (!enable) throw new Error("missing native prompt action");

    await act(async () => {
      enable.dispatchEvent(new window.Event("click", { bubbles: true }));
      // The opt-in chain (permission, token, follow, preference) can outlast a fixed 10 ms on a busy CI runner.
      await waitUntil(
        () =>
          followed.length > 0 &&
          useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn === true &&
          !container?.querySelector('[aria-label="Task notification prompt"]'),
      );
    });

    expect(followed).toEqual([true]);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn).toBe(true);
    expect(container?.querySelector('[aria-label="Task notification prompt"]')).toBeNull();
  });

  test("gives a returning person their browser subscription back without asking", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("subscribed");
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockResolvedValue();
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1, isImpersonating: false });

    await mount();
    await waitUntil(() => useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn === true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Bound once, before the opt-in is claimed; the generation is not posted again.
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.taskPushPromptAnswers)).toBe(JSON.stringify(["user-a"]));

    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(false);
  });

  test("gives the subscription back with the lock-screen privacy the person chose", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: true });
    spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("subscribed");
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockResolvedValue();
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });

    await mount();
    await waitUntil(() => useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn === true);

    expect(reconcile.mock.calls).toEqual([[true]]);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]).toEqual({
      hidePreview: true,
      optedIn: true,
    });
  });

  test("never hands one person's browser subscription to another account signing in", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("subscribed");
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockResolvedValue();
    useAuthStore.setState({ user: user("user-b"), token: "b", accessGeneration: 1, isImpersonating: false });

    await mount();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reconcile).not.toHaveBeenCalled();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-b"]?.optedIn ?? false).toBe(false);

    await renderPrompt(true, "task-b");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptButton("Enable notifications")).toBeTruthy();
  });

  test("claims nothing when the account changes while the browser is being read", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    let resolveAvailability: ((value: "subscribed") => void) | undefined;
    spyOn(pushSubscription, "getPushAvailability").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAvailability = resolve;
        }),
    );
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockResolvedValue();
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1, isImpersonating: false });
    await mount();

    await act(async () => useAuthStore.setState({ user: user("user-b"), token: "b", accessGeneration: 2 }));
    resolveAvailability?.("subscribed");
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(reconcile).not.toHaveBeenCalled();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});
  });

  test("offers Reconnect when giving the browser subscription back could not finish", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("subscribed");
    spyOn(pushSubscription, "reconcilePushSubscription").mockRejectedValue(new Error("offline"));
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1, isImpersonating: false });

    await mount();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn ?? false).toBe(false);

    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptButton("Reconnect")).toBeTruthy();
  });

  test("never moves an admin's browser subscription to the account they are viewing as", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "viewed-user", hidePreview: false });
    const availability = spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("subscribed");
    const reconcile = spyOn(pushSubscription, "reconcilePushSubscription").mockResolvedValue();
    useAuthStore.setState({ user: user("viewed-user"), token: "v", accessGeneration: 1, isImpersonating: true });

    await mount();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(availability).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["viewed-user"]?.optedIn ?? false).toBe(false);
  });

  test("still offers its owner Reconnect after they answered once, and Not now stops offering it", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    globalThis.localStorage.setItem(STORAGE_KEYS.taskPushPromptAnswers, JSON.stringify(["user-a"]));
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptButton("Reconnect")).toBeTruthy();

    await act(async () => promptButton("Not now").click());
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pushDeviceOwner)).toBeNull();
    await renderPrompt(true, "task-b");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(false);
  });

  test("offers Reconnect, with no OS dialog, to a returning person whose browser lost its subscription", async () => {
    const requestPermission = mock(async () => "granted" as const);
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: { permission: "granted", requestPermission },
    });
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    const subscribe = spyOn(pushSubscription, "subscribeToPush").mockResolvedValue(undefined);
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));

    expect(container?.textContent).toContain("Notifications on this device were disconnected");
    await act(async () => {
      promptButton("Reconnect").click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn).toBe(true);
    expect(promptVisible()).toBe(false);
  });

  test("gives a returning person their live phone subscription back without asking", async () => {
    const grantConsent = mock(() => {});
    const saved: string[] = [];
    globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) saved.push(String(init.body));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const plugin = {
      grantConsent,
      checkPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "native-token" }),
      addListener: () => ({ remove() {} }),
    };
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });

    await mount(1, plugin);
    await waitUntil(() => useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn === true);
    await waitUntil(() => saved.length > 0);

    // Consent is re-affirmed only by the existing opted-in path, after the person's own device was recognised.
    expect(grantConsent).toHaveBeenCalled();
    expect(saved.some((body) => body.includes(TEST_ONE_SIGNAL_SUBSCRIPTION_ID))).toBe(true);
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(false);
  });

  test("offers a returning person Reconnect on the phone, without granting OneSignal consent first", async () => {
    const grantConsent = mock(() => {});
    const plugin = {
      grantConsent,
      checkPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "" }),
      addListener: () => ({ remove() {} }),
    };
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await mount(1, plugin);
    await renderPrompt(true, "task-a");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      window.dispatchEvent(new window.Event("blur"));
    });
    await waitUntil(promptVisible);

    expect(promptButton("Reconnect")).toBeTruthy();
    expect(grantConsent).not.toHaveBeenCalled();
  });

  test("turns desktop notifications back on for their returning owner without asking", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    rememberPushDeviceOwner({ userId: "desktop-user", hidePreview: false });
    useAuthStore.setState({ user: user("desktop-user"), token: "d", accessGeneration: 1 });
    await mount();
    // The shell is detected at effect time; a new generation re-runs it as the desktop app.
    Object.assign(window, { todesktop: {} });
    await act(async () => {
      useAuthStore.setState({ accessGeneration: 2 });
      await Promise.resolve();
    });

    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["desktop-user"]?.optedIn).toBe(true);
  });

  test("asks a first-time desktop user to enable, even though Electron reports permission as granted", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    useAuthStore.setState({ user: user("desktop-user"), token: "d", accessGeneration: 1 });
    await mount(0);
    Object.assign(window, { todesktop: {} });
    await renderPrompt(true, "desktop-task");
    await act(async () => {
      await Promise.resolve();
      window.dispatchEvent(new window.Event("blur"));
    });
    await waitUntil(promptVisible);

    expect(promptButton("Enable notifications")).toBeTruthy();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["desktop-user"]?.optedIn ?? false).toBe(false);
  });

  test("Settings turn-off forgets the owner, so nothing is given back afterwards", async () => {
    rememberPushDeviceOwner({ userId: "user-a", hidePreview: false });
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-a");
    useUserPreferencesStore.getState().clearPushSubscriptionRuntime();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pushDeviceOwner)).toBeNull();
  });

  test("asks once per user on this device: Not now keeps it hidden in every later task", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(true);
    await act(async () => promptButton("Not now").click());
    expect(promptVisible()).toBe(false);

    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(false);

    await renderPrompt(true, "task-b");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(false);

    await act(async () => useAuthStore.setState({ user: user("user-b"), token: "b", accessGeneration: 2 }));
    await renderPrompt(true, "task-b");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(true);
  });

  test("does not nudge in the browser while the server push sender is off", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "default" } });
    spyOn(pushSubscription, "getPushAvailability").mockResolvedValue("unavailable");
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));

    expect(pushSubscription.getPushAvailability).toHaveBeenCalled();
    expect(promptVisible()).toBe(false);
  });

  test("remembers a successful Enable even after Settings later turns notifications off", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "default" } });
    spyOn(pushSubscription, "subscribeToPush").mockResolvedValue(undefined);
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    await act(async () => {
      promptButton("Enable notifications").click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(promptVisible()).toBe(false);

    await act(async () => useUserPreferencesStore.setState({ pushPreferencesByUserId: {} }));
    await renderPrompt(true, "task-b");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(promptVisible()).toBe(false);
  });

  test("hides a visible prompt when canonical task following changes externally", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "granted" } });
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    expect(container?.querySelector('[aria-label="Task notification prompt"]')).not.toBeNull();

    promptFollowing = true;
    await renderPrompt(true, "task-a");
    expect(container?.querySelector('[aria-label="Task notification prompt"]')).toBeNull();
  });

  test("subscribes before following, keeps the opt-in, and keeps the follow error visible", async () => {
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: { permission: "default" } });
    const order: string[] = [];
    spyOn(pushSubscription, "subscribeToPush").mockImplementation(async () => {
      order.push("subscribe");
    });
    promptSave = async () => {
      order.push("follow");
      throw new Error("Could not follow this chat");
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await renderPrompt(true, "task-a");
    await act(async () => window.dispatchEvent(new window.Event("blur")));
    const enable = [...(container?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Enable notifications",
    );
    if (!enable) throw new Error("missing browser prompt action");

    await act(async () => {
      enable.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(order).toEqual(["subscribe", "follow"]);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn).toBe(true);
    // The device is opted in but not following this task, so the error stays visible and retryable.
    expect(container?.querySelector('[aria-label="Task notification prompt"]')).not.toBeNull();
    expect(container?.textContent).toContain("Could not follow this chat");
  });

  test("uses the ToDesktop permission path before following from the task prompt", async () => {
    let permission: NotificationPermission = "default";
    const requestPermission = mock(async () => {
      permission = "granted";
      return permission;
    });
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: {
        get permission() {
          return permission;
        },
        requestPermission,
      },
    });
    useAuthStore.setState({ user: user("desktop-user"), token: "desktop-token", accessGeneration: 3 });
    await mount(0);
    Object.assign(window, { todesktop: {} });
    const followed: boolean[] = [];
    promptSave = async (_taskId, following) => {
      followed.push(following);
      return { following };
    };

    await renderPrompt(true, "desktop-task");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      window.dispatchEvent(new window.Event("blur"));
    });
    await waitUntil(() => container?.querySelector('[aria-label="Task notification prompt"]') !== null);
    const enable = [...(container?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Enable notifications",
    );
    if (!enable) throw new Error("missing desktop prompt action");

    await act(async () => {
      enable.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => followed.length === 1);
    });

    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(followed).toEqual([true]);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["desktop-user"]?.optedIn).toBe(true);
  });

  test("binds the exact rotated native token for the claimed user", async () => {
    let listener: ((payload: unknown) => void) | undefined;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "initial-token" }),
      deleteToken: async () => {},
      addListener: (_event: string, callback: (payload: unknown) => void) => {
        listener = callback;
        return { remove: () => {} };
      },
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    await mount(1, plugin);
    await act(async () => {
      useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-a");
      await Promise.resolve();
    });
    listener?.({ token: "rotated-token" });
    const expectedBody = `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`;
    const findBind = () =>
      (globalThis.fetch as ReturnType<typeof mock>).mock.calls.find(
        ([, request]) => (request as RequestInit | undefined)?.body === expectedBody,
      )?.[1] as RequestInit | undefined;
    // The bind is async behind the rotation listener; wait for it instead of a fixed sleep,
    // which lost the race on a loaded CI runner.
    await waitUntil(() => findBind() !== undefined);
    expect(findBind()?.body).toBe(expectedBody);
  });

  test("keeps one rotation listener across preview changes and binds with the current privacy value", async () => {
    let listener: ((payload: unknown) => void) | undefined;
    const remove = mock(() => {});
    const addListener = mock((_event: string, callback: (payload: unknown) => void) => {
      listener = callback;
      return { remove };
    });
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "initial-token" }),
      deleteToken: async () => {},
      addListener,
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } } });
    await mount(1, plugin);
    expect(addListener).toHaveBeenCalledTimes(1);

    await act(async () => {
      useUserPreferencesStore.getState().setPushHidePreview("user-a", true);
      await Promise.resolve();
    });
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();

    listener?.({ token: "rotated-token" });
    const expectedBody = `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":true}`;
    await waitUntil(() =>
      (globalThis.fetch as ReturnType<typeof mock>).mock.calls.some(
        ([, request]) => (request as RequestInit | undefined)?.body === expectedBody,
      ),
    );
    const init = (globalThis.fetch as ReturnType<typeof mock>).mock.calls.find(
      ([, request]) => (request as RequestInit | undefined)?.body === expectedBody,
    )?.[1] as RequestInit;
    expect(init.body).toBe(expectedBody);
  });

  test("removes a native listener that resolves after unmount", async () => {
    let resolveHandle: ((handle: { remove: () => void }) => void) | undefined;
    const remove = mock(() => {});
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "initial-token" }),
      deleteToken: async () => {},
      addListener: () =>
        new Promise<{ remove: () => void }>((resolve) => {
          resolveHandle = resolve;
        }),
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } } });
    await mount(1, plugin);
    await act(async () => root?.unmount());
    resolveHandle?.({ remove });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test("contains a synchronously throwing native listener removal", async () => {
    const remove = mock(() => {
      throw new Error("bridge teardown failed");
    });
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "initial-token" }),
      deleteToken: async () => {},
      addListener: () => ({ remove }),
    };
    useAuthStore.setState({ user: user("user-a"), token: "a", accessGeneration: 1 });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } } });
    await mount(1, plugin);
    await act(async () => root?.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(remove).toHaveBeenCalledTimes(1);
  });
});
