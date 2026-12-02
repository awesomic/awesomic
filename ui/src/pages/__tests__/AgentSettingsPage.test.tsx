import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";

const storage = new Map<string, string>();

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => {
    storage.clear();
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

const userPreferencesModule = await import("../../stores/user-preferences-store");
const { useUserPreferencesStore } = userPreferencesModule;
const desktopNativeNotificationsModule = await import("../../lib/desktop-native-notifications");
const pushSubscriptionModule = await import("../../lib/push-subscription");
const nativePushModule = await import("../../lib/native-push");
const reconcileNativePushTokenForExplicitEnable = nativePushModule.reconcileNativePushTokenForExplicitEnable;
const resetNativePushCoordinatorsForTest = nativePushModule.resetNativePushCoordinatorsForTest;
const uiModule = await import("../../components/ui");
const miraModule = await import("../../components/ui");
// Import the real auth-store before alias mocks are registered so the store
// keeps its real relative bindings.
const authStoreModule = await import("../../stores/auth-store");
const { useAuthStore } = authStoreModule;

let chimeCalls = 0;
let pushAvailability: "unsupported" | "denied" | "unavailable" | "available" | "subscribed" = "available";
let reconcilePushSubscriptionImpl: (hidePreview: boolean) => Promise<void> = async () => {};
let reconcileNativePushTokenForExplicitEnableImpl = reconcileNativePushTokenForExplicitEnable;
const originalFetch = globalThis.fetch;
const originalNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
let nativeFetchCalls: [RequestInfo | URL, RequestInit | undefined][] = [];
const TEST_ONE_SIGNAL_SUBSCRIPTION_ID = "22222222-2222-4222-8222-222222222222";

function TestSwitch({
  checked,
  disabled,
  onCheckedChange,
  "aria-label": ariaLabel,
}: {
  checked?: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  "aria-label"?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked ? "true" : "false"}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
    />
  );
}

const uiTestModule = {
  ...uiModule,
  Switch: TestSwitch,
};
const pushSubscriptionTestModule = {
  ...pushSubscriptionModule,
  getPushAvailability: async () => pushAvailability,
  subscribeToPush: async () => {},
  unsubscribeFromPush: async () => ({ serverDeleted: true, browserUnsubscribed: true }),
  reconcilePushSubscription: (hidePreview: boolean) => reconcilePushSubscriptionImpl(hidePreview),
};
const nativePushTestModule = {
  ...nativePushModule,
  reconcileNativePushTokenForExplicitEnable: (
    ...args: Parameters<typeof nativePushModule.reconcileNativePushTokenForExplicitEnable>
  ) => reconcileNativePushTokenForExplicitEnableImpl(...args),
};

mock.module("@/stores/user-preferences-store", () => userPreferencesModule);
mock.module("@/lib/push-subscription", () => pushSubscriptionTestModule);
mock.module("@/lib/native-push", () => nativePushTestModule);
mock.module("@/lib/completion-sound", () => ({
  playCompletionChime: () => {
    chimeCalls += 1;
  },
}));
mock.module("@/lib/image-models", () => {
  const options = [
    {
      id: "google/gemini-3.1-flash-image",
      label: "Nano Banana 2",
      provider: "google",
      description: "Fast default for generation and natural-language edits.",
      supportsEdit: true,
    },
  ];
  return {
    DEFAULT_IMAGE_MODEL_ID: options[0].id,
    IMAGE_MODEL_OPTIONS: options,
    normalizeImageModelId: () => options[0].id,
  };
});
mock.module("@/components/task-settings/AgentModelSelector", () => ({
  AgentModelSelector: ({
    model,
    reasoningEffort,
    onModelChange,
  }: {
    model: string;
    reasoningEffort: string;
    onModelChange: (model: "claude-sonnet-4-6") => void;
  }) => (
    <button type="button" data-testid="agent-model-selector" onClick={() => onModelChange("claude-sonnet-4-6")}>
      {model}:{reasoningEffort}
    </button>
  ),
}));
mock.module("@/lib/video-models", () => {
  const options = [
    {
      id: "google/veo-3.1-lite",
      label: "Veo 3.1 Lite",
      provider: "google",
      description: "Fast default with native audio for quick motion drafts.",
      resolutions: ["720p", "1080p"],
      durationLabel: "4 / 6 / 8s",
      hasAudio: true,
    },
  ];
  return {
    DEFAULT_VIDEO_MODEL_ID: options[0].id,
    VIDEO_MODEL_OPTIONS: options,
    normalizeVideoModelId: () => options[0].id,
  };
});
mock.module("@/components/settings/VideoModelOption", () => ({
  VideoModelOption: ({ model, id, selected }: { model: { label: string }; id: string; selected: boolean }) => (
    <button type="button" id={id} aria-pressed={selected}>
      {model.label}
    </button>
  ),
}));
mock.module("@/components/settings/ModelAvailabilitySection", () => ({
  ModelAvailabilitySection: () => <div data-testid="model-availability-section" />,
}));
// Connected-agent setup has its own suite and must not issue requests in notification tests.
mock.module("@/components/settings/ConnectAgentsSection", () => ({
  ConnectAgentsSection: () => <div data-testid="connect-agents-section" />,
}));
mock.module("@/components/settings/ProviderSubscriptionsSection", () => ({
  ProviderSubscriptionsSection: () => <div data-testid="provider-subscriptions-section" />,
}));
mock.module("@/components/settings/ImageModelOption", () => ({
  ImageModelOption: ({ model, id, selected }: { model: { label: string }; id: string; selected: boolean }) => (
    <button type="button" id={id} aria-pressed={selected}>
      {model.label}
    </button>
  ),
}));
const miraTestModule = {
  ...miraModule,
  // Radix RadioGroup does not mount under linkedom; the model tiles are proven
  // in the browser, so the page only needs the group to render its children.
  RadioGroup: ({ children }: { children?: ReactNode }) => <div role="radiogroup">{children}</div>,
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    onClick ? (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ) : (
      children
    ),
};

const uiMock = { ...uiTestModule, ...miraTestModule, Switch: TestSwitch };
mock.module("@/components/ui", () => uiMock);
mock.module("@/components/ui/index", () => uiMock);

mock.module("@/stores/auth-store", () => authStoreModule);

const { AgentSettingsPage } = await import("../AgentSettingsPage");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

function clearNativePlatform(): void {
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  delete (window as Window & { todesktop?: unknown }).todesktop;
}

function setupDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
  });
  Object.defineProperty(window, "history", {
    configurable: true,
    value: { state: { idx: 0 } },
  });
  clearNativePlatform();
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  return container as unknown as HTMLElement;
}

async function renderAgentSettings(
  beforeRender?: () => void,
  initialEntries: string[] = ["/settings/agent"],
): Promise<HTMLElement> {
  const container = setupDom();
  beforeRender?.();
  await act(async () => {
    mountedRoot?.render(
      <MemoryRouter initialEntries={initialEntries} initialIndex={initialEntries.length - 1}>
        <AgentSettingsPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function LocationProbe() {
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="settings-location">{useLocation().pathname}</output>
      <button type="button" data-testid="settings-forward" onClick={() => navigate(1)}>
        Forward
      </button>
    </div>
  );
}

function findSoundSwitch(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    'button[role="switch"][aria-label="Play a sound when the agent finishes"]',
  );
  if (!button) throw new Error("missing completion sound switch");
  return button;
}

function findPreviewButton(container: HTMLElement): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent === "Play sound",
  );
  if (!button) throw new Error("missing completion sound preview button");
  return button;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  storage.clear();
  chimeCalls = 0;
  pushAvailability = "available";
  reconcilePushSubscriptionImpl = async () => {};
  reconcileNativePushTokenForExplicitEnableImpl = reconcileNativePushTokenForExplicitEnable;
  resetNativePushCoordinatorsForTest();
  useUserPreferencesStore.setState({
    agentProvider: "codex",
    agentModel: "gpt-5.5",
    favoriteAgentModel: "gpt-5.5",
    agentModelByTask: {},
    agentReasoningEffort: "high",
    soundEnabled: true,
    pushPreferencesByUserId: {},
  });
  useAuthStore.setState({ user: null, token: null, accessGeneration: 0 });
  clearNativePlatform();
  if (originalNotification) Object.defineProperty(globalThis, "Notification", originalNotification);
  else delete (globalThis as { Notification?: unknown }).Notification;
  globalThis.fetch = originalFetch;
  nativeFetchCalls = [];
});

function enableNativeShell(plugin: Record<string, unknown>) {
  let eventToken: string | null = null;
  let permissionGranted: boolean | null = null;
  let subscriptionOptedIn: boolean | null = null;
  const call = (name: string, ...args: unknown[]) =>
    (plugin[name] as ((...values: unknown[]) => unknown) | undefined)?.(...args);
  const permission = async () => {
    if (permissionGranted !== null) return permissionGranted;
    const result = (await call("checkPermissions")) as { receive?: unknown } | undefined;
    return result?.receive === "granted";
  };
  const oneSignalPlugin = {
    setConsentRequired: async () => {},
    initialize: async () => {},
    setConsentGiven: async () => {},
    getPermission: async () => ({ permission: await permission() }),
    canRequestPermission: async () => ({
      canRequest: ((await call("checkPermissions")) as { receive?: unknown } | undefined)?.receive === "prompt",
    }),
    requestPermission: async () => {
      permissionGranted =
        ((await call("requestPermissions")) as { receive?: unknown } | undefined)?.receive === "granted";
      return { permission: permissionGranted };
    },
    getPushSubscriptionId: async () => ({ id: TEST_ONE_SIGNAL_SUBSCRIPTION_ID }),
    getPushSubscriptionToken: async () => {
      if (eventToken) return { token: eventToken };
      const result = (await call("getToken")) as { token?: unknown } | undefined;
      return { token: result?.token ?? null };
    },
    getPushSubscriptionOptedIn: async () => ({ optedIn: subscriptionOptedIn ?? (await permission()) }),
    optInPushSubscription: async () => {
      subscriptionOptedIn = true;
    },
    optOutPushSubscription: async () => {
      subscriptionOptedIn = false;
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
  Object.assign(window, {
    __AWESOMIC_SHELL__: {
      version: 1,
      plugins: [
        { name: "AwesomicShell", version: 1 },
        { name: "OneSignalCapacitor", version: 1 },
      ],
    },
    Capacitor: { Plugins: { AwesomicShell: { openIOSSettings() {} }, OneSignalCapacitor: oneSignalPlugin } },
  });
}

function installNativeFetch() {
  nativeFetchCalls = [];
  globalThis.fetch = async (input, init) => {
    nativeFetchCalls.push([input, init]);
    return new Response(null, { status: 204 });
  };
}

async function waitUntil(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for test state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function taskNotificationSwitch(container: HTMLElement): HTMLButtonElement {
  const control = container.querySelector<HTMLButtonElement>('button[aria-label="Enable task notifications"]');
  if (!control) throw new Error("missing task notification switch");
  return control;
}

afterAll(() => {
  mock.restore();
});

describe("AgentSettingsPage completion sound setting", () => {
  test("shows the fixed OpenAI Whisper voice-input model", async () => {
    const container = await renderAgentSettings();

    expect(container.textContent).toContain("Voice input");
    expect(container.textContent).toContain("OpenAI Whisper");
    expect(container.textContent).toContain("whisper-1");
    expect(container.textContent).toContain("Audio usage appears under Other");
  });

  test("restores the completion sound control on the agent settings page", async () => {
    const container = await renderAgentSettings();

    expect(container.textContent).toContain("Completion sound");
    expect(container.textContent).toContain("Play a soft chime when the agent finishes a turn");
    expect(findSoundSwitch(container).getAttribute("aria-checked")).toBe("true");
    // Model availability stays here; personal AI accounts moved to Settings → Models.
    expect(container.querySelector('[data-testid="provider-subscriptions-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="model-availability-section"]')).not.toBeNull();
  });

  test("turning sound back on persists the preference and previews the chime", async () => {
    useUserPreferencesStore.setState({ soundEnabled: false });
    const container = await renderAgentSettings();
    const soundSwitch = findSoundSwitch(container);

    expect(soundSwitch.getAttribute("aria-checked")).toBe("false");
    act(() => {
      soundSwitch.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(useUserPreferencesStore.getState().soundEnabled).toBe(true);
    expect(chimeCalls).toBe(1);
    expect(findSoundSwitch(container).getAttribute("aria-checked")).toBe("true");
  });

  test("turning sound off persists silently", async () => {
    const container = await renderAgentSettings();
    const soundSwitch = findSoundSwitch(container);

    act(() => {
      soundSwitch.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(useUserPreferencesStore.getState().soundEnabled).toBe(false);
    expect(chimeCalls).toBe(0);
    expect(findSoundSwitch(container).getAttribute("aria-checked")).toBe("false");
  });

  test("previews the completion sound without changing the preference", async () => {
    useUserPreferencesStore.setState({ soundEnabled: false });
    const container = await renderAgentSettings();

    act(() => {
      findPreviewButton(container).dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(chimeCalls).toBe(1);
    expect(useUserPreferencesStore.getState().soundEnabled).toBe(false);
    expect(findSoundSwitch(container).getAttribute("aria-checked")).toBe("false");
  });

  test("uses the favorited default model instead of the last ad-hoc chat model", async () => {
    useUserPreferencesStore.setState({
      agentModel: "claude-haiku-4-5",
      favoriteAgentModel: "gpt-5.5",
      agentReasoningEffort: "xhigh",
    });
    const container = await renderAgentSettings();
    const selector = container.querySelector<HTMLButtonElement>('[data-testid="agent-model-selector"]');
    if (!selector) throw new Error("missing agent model selector");

    expect(selector.textContent).toBe("gpt-5.5:xhigh");

    act(() => {
      selector.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(useUserPreferencesStore.getState().favoriteAgentModel).toBe("claude-sonnet-4-6");
  });

  test("renders unavailable settings as non-interactive after the availability read settles", async () => {
    pushAvailability = "unavailable";
    const container = await renderAgentSettings();
    const switchButton = container.querySelector<HTMLButtonElement>('button[aria-label="Enable task notifications"]');
    expect(switchButton?.disabled).toBe(true);
    expect(container.textContent).toContain("Task notifications are unavailable right now.");
  });

  test("does not render a different account's existing browser subscription as enabled", async () => {
    pushAvailability = "subscribed";
    useAuthStore.setState({
      user: {
        id: "user-b",
        email: "user-b@example.test",
        name: "User B",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-a": { hidePreview: true, optedIn: true } },
    });
    const container = await renderAgentSettings();
    const switchButton = container.querySelector<HTMLButtonElement>('button[aria-label="Enable task notifications"]');
    expect(switchButton?.getAttribute("aria-checked")).toBe("false");
  });
});

describe("AgentSettingsPage native task notifications", () => {
  test("describes a native shell without OneSignal as unavailable in this app version", async () => {
    const container = await renderAgentSettings(() => {
      Object.assign(window, {
        __AWESOMIC_SHELL__: {
          version: 1,
          plugins: [{ name: "AwesomicShell", version: 1 }],
        },
        Capacitor: { Plugins: { AwesomicShell: { openIOSSettings() {} } } },
      });
    });

    expect(container.textContent).toContain("Task notifications are unavailable in this app version.");
    expect(container.textContent).not.toContain("This browser does not support task notifications.");
  });

  test("preserves the browser unsupported copy", async () => {
    pushAvailability = "unsupported";
    const container = await renderAgentSettings();

    expect(container.textContent).toContain("This browser does not support task notifications.");
    expect(container.textContent).not.toContain("Task notifications are unavailable in this app version.");
  });

  test("routes desktop settings opt-in and opt-out through OS permission and notification cleanup", async () => {
    let permission: NotificationPermission = "default";
    const requestPermission = mock(async () => {
      permission = "granted";
      return permission;
    });
    const close = mock(() => {});
    class DesktopNotification {
      static get permission(): NotificationPermission {
        return permission;
      }
      static requestPermission = requestPermission;
      onclick: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close() {
        close();
        this.onclose?.();
      }
    }
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: DesktopNotification as unknown as typeof Notification,
    });
    useAuthStore.setState({
      user: {
        id: "desktop-user",
        email: "desktop@example.test",
        name: "Desktop User",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "desktop-token",
      accessGeneration: 9,
    });
    const container = await renderAgentSettings(() => Object.assign(window, { todesktop: {} }));

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(
        () => useUserPreferencesStore.getState().pushPreferencesByUserId["desktop-user"]?.optedIn === true,
      );
    });

    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(taskNotificationSwitch(container).getAttribute("aria-checked")).toBe("true");
    expect(
      desktopNativeNotificationsModule.showDesktopTaskNotification(
        "desktop-user",
        false,
        { taskId: "task-1", title: "Desktop task", activityAt: "2026-08-21T00:00:00Z" },
        () => {},
      ),
    ).toBe(true);

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => useUserPreferencesStore.getState().pushPreferencesByUserId["desktop-user"] === undefined);
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(taskNotificationSwitch(container).getAttribute("aria-checked")).toBe("false");
  });

  test("does not leak a stale preview-privacy rejection into a replacement account", async () => {
    let tokenReads = 0;
    let rejectToken: ((reason?: unknown) => void) | undefined;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: () => {
        tokenReads += 1;
        return tokenReads === 1
          ? Promise.resolve({ token: "native-token" })
          : new Promise<{ token: string }>((_resolve, reject) => {
              rejectToken = reject;
            });
      },
      deleteToken: async () => {},
      addListener() {},
    };
    useAuthStore.setState({
      user: {
        id: "user-a",
        email: "user-a@example.test",
        name: "User A",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "a",
      accessGeneration: 1,
    });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } } });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));
    const preview = container.querySelector<HTMLButtonElement>('button[aria-label="Hide notification preview text"]');
    if (!preview) throw new Error("missing preview switch");
    await act(async () => preview.dispatchEvent(new window.Event("click", { bubbles: true })));
    await act(async () => {
      useAuthStore.setState({
        user: {
          id: "user-b",
          email: "user-b@example.test",
          name: "User B",
          role: "user",
          avatarUrl: null,
          teamId: null,
          teamName: null,
          teamRole: null,
        },
        token: "b",
        accessGeneration: 2,
      });
      await Promise.resolve();
    });
    rejectToken?.(new Error("offline"));
    await act(async () => await Promise.resolve());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-b"]).toBeUndefined();
  });

  test("uses the native availability check without Web Push and binds before claiming enabled after the click", async () => {
    const calls: string[] = [];
    const plugin = {
      checkPermissions: async () => {
        calls.push("check");
        return { receive: "prompt" };
      },
      requestPermissions: async () => {
        calls.push("request");
        return { receive: "granted" };
      },
      getToken: async () => {
        calls.push("token");
        return { token: "native-token" };
      },
      deleteToken: async () => {},
      addListener() {},
    };
    installNativeFetch();
    useAuthStore.setState({
      user: {
        id: "user-a",
        email: "user-a@example.test",
        name: "User A",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));
    expect(calls).toEqual(["check", "check"]);
    expect(taskNotificationSwitch(container).getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(
        () =>
          nativeFetchCalls.some(
            ([, init]) => init?.body === `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`,
          ) && useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn === true,
      );
    });
    expect(calls).toContain("request");
    expect(calls).toContain("token");
    expect(calls.indexOf("request")).toBeLessThan(calls.indexOf("token"));
    expect(nativeFetchCalls.map(([, init]) => init?.body)).toContain(
      `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`,
    );
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]?.optedIn).toBe(true);
  });

  test("waits for the delayed native token event when the first settings token read is not ready", async () => {
    let subscriptionReady: ((payload: unknown) => void) | undefined;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => {
        throw new Error("APNs token is not ready");
      },
      deleteToken: async () => {},
      addListener(_event: string, callback: (payload: unknown) => void) {
        subscriptionReady = callback;
        return { remove: async () => {} };
      },
    };
    installNativeFetch();
    useAuthStore.setState({
      user: {
        id: "delayed-token-user",
        email: "delayed@example.test",
        name: "Delayed Token",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "delayed-auth",
      accessGeneration: 9,
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(nativeFetchCalls).toHaveLength(0);

    await act(async () => {
      subscriptionReady?.({ token: "delayed-native-token" });
      await waitUntil(() =>
        nativeFetchCalls.some(
          ([, init]) => init?.body === `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`,
        ),
      );
    });

    expect(
      nativeFetchCalls.some(
        ([, init]) => init?.body === `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`,
      ),
    ).toBe(true);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["delayed-token-user"]?.optedIn).toBe(true);
  });

  test("keeps granted native registration disabled until POST succeeds", async () => {
    let resolveBinding: ((response: Response) => void) | undefined;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "pending-native-token" }),
      deleteToken: async () => {},
      addListener: () => ({ remove() {} }),
    };
    globalThis.fetch = (async (input, init) => {
      nativeFetchCalls.push([input, init]);
      return new Promise<Response>((resolve) => {
        resolveBinding = resolve;
      });
    }) as typeof fetch;
    useAuthStore.setState({
      user: {
        id: "pending-registration-user",
        email: "pending@example.test",
        name: "Pending Registration",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "pending-auth",
      accessGeneration: 10,
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() =>
        nativeFetchCalls.some(
          ([, init]) => init?.body === `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`,
        ),
      );
    });

    expect(
      nativeFetchCalls.some(
        ([, init]) => init?.body === `{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":false}`,
      ),
    ).toBe(true);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["pending-registration-user"]).toBeUndefined();

    resolveBinding?.(new Response(null, { status: 204 }));
    await act(async () => {
      await waitUntil(
        () => useUserPreferencesStore.getState().pushPreferencesByUserId["pending-registration-user"]?.optedIn === true,
      );
    });
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["pending-registration-user"]?.optedIn).toBe(true);
  });

  test("offers a friendly explicit retry after native token readiness fails and enables only after retry succeeds", async () => {
    let readinessAttempts = 0;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "retry-native-token" }),
      deleteToken: async () => {},
      addListener: () => ({ remove() {} }),
    };
    installNativeFetch();
    reconcileNativePushTokenForExplicitEnableImpl = (...args) => {
      readinessAttempts += 1;
      return readinessAttempts === 1
        ? Promise.reject(new nativePushModule.NativePushRegistrationError("token_read_rejected"))
        : reconcileNativePushTokenForExplicitEnable(...args);
    };
    useAuthStore.setState({
      user: {
        id: "retry-registration-user",
        email: "retry@example.test",
        name: "Retry Registration",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "retry-auth",
      accessGeneration: 11,
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["retry-registration-user"]).toBeUndefined();
    expect(container.textContent).toContain(
      "This phone allowed notifications, but this device did not finish registering. Please try again.",
    );
    expect(container.textContent).toContain(
      "Notification permission is on, but this phone still needs to finish registering.",
    );
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Retry registration",
    );
    if (!retry) throw new Error("missing native registration retry action");

    await act(async () => {
      retry.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(
        () =>
          nativeFetchCalls.length === 1 &&
          useUserPreferencesStore.getState().pushPreferencesByUserId["retry-registration-user"]?.optedIn === true,
      );
    });

    expect(readinessAttempts).toBe(2);
    expect(nativeFetchCalls).toHaveLength(1);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["retry-registration-user"]?.optedIn).toBe(true);
    expect(container.textContent).not.toContain("Retry registration");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  test("keeps a native token bind failure generic without offering registration retry", async () => {
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "bind-failure-token" }),
      deleteToken: async () => {},
      addListener: () => ({ remove() {} }),
    };
    globalThis.fetch = (async (input, init) => {
      nativeFetchCalls.push([input, init]);
      return new Response("private registration failure", { status: 500 });
    }) as typeof fetch;
    useAuthStore.setState({
      user: {
        id: "bind-failure-user",
        email: "bind-failure@example.test",
        name: "Bind Failure",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "bind-failure-auth",
      accessGeneration: 12,
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));

    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      // Wait for the alert, not a fixed 50 ms: on a loaded CI runner the failed bind had not
      // rendered its alert yet, which failed the test without any bug in the page.
      const deadline = Date.now() + 5_000;
      while (!container.querySelector('[role="alert"]') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });

    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["bind-failure-user"]).toBeUndefined();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("API error 500");
    expect(container.textContent).not.toContain(nativePushModule.NATIVE_PUSH_REGISTRATION_RETRY_MESSAGE);
    expect(container.textContent).not.toContain("Retry registration");
    expect(container.textContent).not.toContain("private registration failure");
  });

  test("uses the native disable endpoint and plugin delete path", async () => {
    const calls: string[] = [];
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => {
        calls.push("token");
        return { token: "native-token" };
      },
      deleteToken: async () => {
        calls.push("delete");
      },
      addListener() {},
    };
    installNativeFetch();
    useAuthStore.setState({
      user: {
        id: "user-a",
        email: "user-a@example.test",
        name: "User A",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    });
    useUserPreferencesStore.setState({ pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } } });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));
    calls.length = 0;
    await act(async () => {
      taskNotificationSwitch(container).dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toContain("delete");
    expect(nativeFetchCalls.some(([, init]) => init?.method === "DELETE")).toBe(true);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-a"]).toBeUndefined();
  });

  test("serializes conflicting notification settings actions until the native binding and preview preference agree", async () => {
    let resolveBinding: ((response: Response) => void) | undefined;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "native-token" }),
      deleteToken: async () => {},
      addListener() {},
    };
    nativeFetchCalls = [];
    globalThis.fetch = (async (input, init) => {
      nativeFetchCalls.push([input, init]);
      return new Promise<Response>((resolve) => {
        resolveBinding = resolve;
      });
    }) as typeof fetch;
    useAuthStore.setState({
      user: {
        id: "race-user",
        email: "race-user@example.test",
        name: "Race User",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "race-token",
      accessGeneration: 73,
    });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "race-user": { hidePreview: false, optedIn: true } },
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));
    const previewSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide notification preview text"]',
    );
    if (!previewSwitch) throw new Error("missing preview switch");

    await act(async () => {
      previewSwitch.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => nativeFetchCalls.length === 1);
    });

    const notificationSwitch = taskNotificationSwitch(container);
    expect(previewSwitch.getAttribute("aria-checked")).toBe("true");
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["race-user"]).toEqual({
      hidePreview: true,
      optedIn: true,
    });
    expect(previewSwitch.disabled).toBe(true);
    expect(notificationSwitch.disabled).toBe(true);
    notificationSwitch.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(nativeFetchCalls).toHaveLength(1);
    expect(nativeFetchCalls[0]?.[1]?.body).toBe(`{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hide_preview":true}`);

    resolveBinding?.(new Response(null, { status: 204 }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["race-user"]).toEqual({
      hidePreview: true,
      optedIn: true,
    });
    expect(previewSwitch.disabled).toBe(false);
    expect(notificationSwitch.disabled).toBe(false);
  });

  test("restores the current native user's preview preference when its bind is rejected", async () => {
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      requestPermissions: async () => ({ receive: "granted" }),
      getToken: async () => ({ token: "native-token" }),
      deleteToken: async () => {},
      addListener() {},
    };
    globalThis.fetch = async () => new Response("rejected", { status: 500 });
    useAuthStore.setState({
      user: {
        id: "reject-user",
        email: "reject-user@example.test",
        name: "Reject User",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "reject-token",
      accessGeneration: 81,
    });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "reject-user": { hidePreview: false, optedIn: true } },
    });
    const container = await renderAgentSettings(() => enableNativeShell(plugin));
    const previewSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide notification preview text"]',
    );
    if (!previewSwitch) throw new Error("missing preview switch");

    await act(async () => {
      previewSwitch.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => container.querySelector('[role="alert"]')?.textContent === "API error 500");
    });

    expect(previewSwitch.getAttribute("aria-checked")).toBe("false");
    expect(previewSwitch.disabled).toBe(false);
    expect(taskNotificationSwitch(container).disabled).toBe(false);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["reject-user"]).toEqual({
      hidePreview: false,
      optedIn: true,
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("API error 500");
  });

  test("keeps browser preview changes optimistic and restores them when reconciliation fails", async () => {
    let rejectReconciliation: ((reason?: unknown) => void) | undefined;
    const reconciliations: boolean[] = [];
    reconcilePushSubscriptionImpl = (hidePreview) => {
      reconciliations.push(hidePreview);
      return new Promise<void>((_resolve, reject) => {
        rejectReconciliation = reject;
      });
    };
    useAuthStore.setState({
      user: {
        id: "browser-user",
        email: "browser-user@example.test",
        name: "Browser User",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
    });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "browser-user": { hidePreview: false, optedIn: true } },
    });
    const container = await renderAgentSettings();
    const previewSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide notification preview text"]',
    );
    if (!previewSwitch) throw new Error("missing preview switch");

    await act(async () => {
      previewSwitch.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(previewSwitch.getAttribute("aria-checked")).toBe("true");
    expect(previewSwitch.disabled).toBe(true);
    expect(taskNotificationSwitch(container).disabled).toBe(true);
    expect(reconciliations).toEqual([true]);

    rejectReconciliation?.(new Error("browser offline"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(previewSwitch.getAttribute("aria-checked")).toBe("false");
    expect(previewSwitch.disabled).toBe(false);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["browser-user"]).toEqual({
      hidePreview: false,
      optedIn: true,
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("browser offline");
  });

  test("opens phone settings only after the explicit denied-permission recovery click", async () => {
    let settingsCalls = 0;
    let permissionChecks = 0;
    const oneSignalPlugin = {
      checkPermissions: async () => {
        permissionChecks += 1;
        return { receive: "denied" };
      },
      requestPermissions: async () => ({ receive: "denied" }),
      getToken: async () => ({ token: "native-token" }),
      deleteToken: async () => {},
      addListener() {},
    };
    const container = await renderAgentSettings(() => {
      enableNativeShell(oneSignalPlugin);
      const nativePushPlugin = window.Capacitor?.Plugins?.OneSignalCapacitor;
      window.Capacitor = {
        Plugins: {
          AwesomicShell: {
            openIOSSettings: async () => {
              settingsCalls += 1;
              return undefined;
            },
          },
          OneSignalCapacitor: nativePushPlugin,
        },
      };
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(permissionChecks).toBe(2);
    expect(container.textContent).toContain("Phone notification permission is denied");
    expect(settingsCalls).toBe(0);
    const settingsButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Open phone settings",
    );
    if (!settingsButton) throw new Error("missing phone settings recovery button");
    await act(async () => {
      settingsButton.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      await Promise.resolve();
    });
    expect(settingsCalls).toBe(1);
  });

  test("refreshes denied native permission after Settings returns to the foreground and removes the recovery listener", async () => {
    let permission: "denied" | "granted" = "denied";
    let permissionChecks = 0;
    const oneSignalPlugin = {
      checkPermissions: async () => {
        permissionChecks += 1;
        return { receive: permission };
      },
      requestPermissions: async () => ({ receive: permission }),
      getToken: async () => ({ token: "native-token" }),
      deleteToken: async () => {},
      addListener() {},
    };
    useAuthStore.setState({
      user: {
        id: "permission-user",
        email: "permission@example.test",
        name: "Permission User",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "permission-token",
      accessGeneration: 74,
    });
    const container = await renderAgentSettings(() => {
      enableNativeShell(oneSignalPlugin);
      const nativePushPlugin = window.Capacitor?.Plugins?.OneSignalCapacitor;
      window.Capacitor = {
        Plugins: {
          AwesomicShell: { openIOSSettings: async () => undefined },
          OneSignalCapacitor: nativePushPlugin,
        },
      };
    });
    await act(async () => await Promise.resolve());
    const removeListener = spyOn(document, "removeEventListener");
    const settingsButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Open phone settings",
    );
    if (!settingsButton) throw new Error("missing phone settings recovery button");

    await act(async () => {
      settingsButton.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    permission = "granted";
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(permissionChecks).toBeGreaterThanOrEqual(2);
    expect(taskNotificationSwitch(container).disabled).toBe(false);
    expect(removeListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    const checksAfterRecovery = permissionChecks;
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(permissionChecks).toBe(checksAfterRecovery);
    removeListener.mockRestore();
  });
});
