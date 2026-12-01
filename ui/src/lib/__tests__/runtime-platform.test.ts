import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { instanceUiDefaults } from "../instance-ui-defaults";
import {
  ONE_SIGNAL_APP_ID,
  ONE_SIGNAL_GET_PERMISSION_METHOD,
  ONE_SIGNAL_GET_SUBSCRIPTION_ID_METHOD,
  ONE_SIGNAL_GET_SUBSCRIPTION_TOKEN_METHOD,
  ONE_SIGNAL_NOTIFICATION_CLICK_EVENT,
  ONE_SIGNAL_OPT_OUT_METHOD,
  ONE_SIGNAL_PERMISSION_CHANGED_EVENT,
  ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT,
  ONE_SIGNAL_REQUEST_PERMISSION_METHOD,
  ONE_SIGNAL_SET_CONSENT_REQUIRED_METHOD,
} from "../native-push";
import {
  canOpenIOSSettings,
  isNativeShell,
  NATIVE_MESSAGING_PLUGIN,
  NATIVE_SETTINGS_METHOD,
  NATIVE_SHELL_GLOBAL,
  NATIVE_SHELL_PLUGIN,
  nativeExternalLinkPolicy,
  nativePlugin,
  openIOSSettings,
} from "../runtime-platform";

const originalGlobals = {
  window: (globalThis as Record<string, unknown>).window,
  document: (globalThis as Record<string, unknown>).document,
};

beforeEach(() => {
  const { window: testWindow } = parseHTML("<!doctype html><html></html>");
  Object.assign(globalThis, {
    window: testWindow,
    document: testWindow.document,
  });
});

describe("iOS Settings bridge", () => {
  test("accepts only the compiled empty successful response", async () => {
    (window as Window & { __AWESOMIC_SHELL__?: unknown; Capacitor?: unknown }).__AWESOMIC_SHELL__ = {
      version: 1,
      plugins: [{ name: "AwesomicShell", version: 1 }],
    };
    (window as Window & { Capacitor?: unknown }).Capacitor = {
      Plugins: { AwesomicShell: { openIOSSettings: async () => undefined } },
    };
    expect(canOpenIOSSettings()).toBe(true);
    expect(await openIOSSettings()).toBe(true);
    (window as Window & { Capacitor?: unknown }).Capacitor = {
      Plugins: { AwesomicShell: { openIOSSettings: async () => ({ success: true }) } },
    };
    expect(await openIOSSettings()).toBe(false);
    (window as Window & { Capacitor?: unknown }).Capacitor = { Plugins: { AwesomicShell: {} } };
    expect(canOpenIOSSettings()).toBe(false);
  });
});

afterEach(() => {
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  // Other lib suites assume a window-less runtime; do not leak this DOM into them.
  for (const [key, value] of Object.entries(originalGlobals)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = value;
  }
});

describe("native shell contract", () => {
  test("keeps every bridge-contract literal named at the consumer boundary", () => {
    expect({
      NATIVE_SHELL_GLOBAL,
      NATIVE_SHELL_PLUGIN,
      NATIVE_SETTINGS_METHOD,
      NATIVE_MESSAGING_PLUGIN,
      ONE_SIGNAL_APP_ID,
      ONE_SIGNAL_SET_CONSENT_REQUIRED_METHOD,
      ONE_SIGNAL_GET_PERMISSION_METHOD,
      ONE_SIGNAL_REQUEST_PERMISSION_METHOD,
      ONE_SIGNAL_GET_SUBSCRIPTION_ID_METHOD,
      ONE_SIGNAL_GET_SUBSCRIPTION_TOKEN_METHOD,
      ONE_SIGNAL_OPT_OUT_METHOD,
      ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT,
      ONE_SIGNAL_PERMISSION_CHANGED_EVENT,
      ONE_SIGNAL_NOTIFICATION_CLICK_EVENT,
    }).toEqual({
      NATIVE_SHELL_GLOBAL: "__AWESOMIC_SHELL__",
      NATIVE_SHELL_PLUGIN: "AwesomicShell",
      NATIVE_SETTINGS_METHOD: "openIOSSettings",
      NATIVE_MESSAGING_PLUGIN: "OneSignalCapacitor",
      ONE_SIGNAL_APP_ID: instanceUiDefaults.oneSignalAppId,
      ONE_SIGNAL_SET_CONSENT_REQUIRED_METHOD: "setConsentRequired",
      ONE_SIGNAL_GET_PERMISSION_METHOD: "getPermission",
      ONE_SIGNAL_REQUEST_PERMISSION_METHOD: "requestPermission",
      ONE_SIGNAL_GET_SUBSCRIPTION_ID_METHOD: "getPushSubscriptionId",
      ONE_SIGNAL_GET_SUBSCRIPTION_TOKEN_METHOD: "getPushSubscriptionToken",
      ONE_SIGNAL_OPT_OUT_METHOD: "optOutPushSubscription",
      ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT: "pushSubscriptionChange",
      ONE_SIGNAL_PERMISSION_CHANGED_EVENT: "permissionChange",
      ONE_SIGNAL_NOTIFICATION_CLICK_EVENT: "notificationClick",
    });
  });

  test("accepts only the exact __AWESOMIC_SHELL__ v1 plugin entry and compiled method", () => {
    const nativeWindow = window as Window & {
      __AWESOMIC_SHELL__?: unknown;
      Capacitor?: unknown;
    };
    nativeWindow.__AWESOMIC_SHELL__ = {
      version: 1,
      plugins: [{ name: "AwesomicShell", version: 1 }],
    };
    nativeWindow.Capacitor = {
      Plugins: { AwesomicShell: { openIOSSettings() {} } },
    };
    expect(isNativeShell()).toBe(true);
    expect(nativePlugin("AwesomicShell", ["openIOSSettings"])).not.toBeNull();
    nativeWindow.__AWESOMIC_SHELL__ = {
      version: 2,
      plugins: [{ name: "AwesomicShell", version: 1 }],
    };
    expect(isNativeShell()).toBe(false);
  });

  test("fails closed for malformed, duplicate, newer, non-integer, and incomplete contracts", async () => {
    const nativeWindow = window as Window & {
      __AWESOMIC_SHELL__?: unknown;
      Capacitor?: unknown;
    };
    const invalid = [
      undefined,
      { version: 1, plugins: [{ name: "AwesomicShell", version: 2 }] },
      { version: 1.5, plugins: [{ name: "AwesomicShell", version: 1 }] },
      {
        version: 1,
        plugins: [
          { name: "AwesomicShell", version: 1 },
          { name: "AwesomicShell", version: 1 },
        ],
      },
      {
        version: 1,
        plugins: [
          { name: "AwesomicShell", version: 1 },
          { name: "OneSignalCapacitor", version: 1.2 },
        ],
      },
      {
        version: 1,
        plugins: [
          { name: "AwesomicShell", version: 1 },
          { name: "FuturePlugin", version: 3 },
          { name: "FuturePlugin", version: 3 },
        ],
      },
      {
        version: 1,
        plugins: [
          { name: "AwesomicShell", version: 1 },
          { name: 2, version: 1 },
        ],
      },
    ];
    for (const handshake of invalid) {
      nativeWindow.__AWESOMIC_SHELL__ = handshake;
      nativeWindow.Capacitor = { Plugins: { AwesomicShell: {} } };
      expect(isNativeShell()).toBe(false);
      expect(nativePlugin("AwesomicShell", ["openIOSSettings"])).toBeNull();
    }
    nativeWindow.__AWESOMIC_SHELL__ = {
      version: 1,
      plugins: [{ name: "AwesomicShell", version: 1 }],
    };
    nativeWindow.Capacitor = { Plugins: { AwesomicShell: {} } };
    await openIOSSettings();
    expect(
      nativePlugin("OneSignalCapacitor", [
        "getPermission",
        "requestPermission",
        "getPushSubscriptionId",
        "optOutPushSubscription",
        "addListener",
      ]),
    ).toBeNull();
    nativeWindow.__AWESOMIC_SHELL__ = {
      version: 1,
      plugins: [
        { name: "AwesomicShell", version: 1 },
        { name: "FuturePlugin", version: 3 },
      ],
    };
    nativeWindow.Capacitor = { Plugins: { AwesomicShell: { openIOSSettings() {} } } };
    expect(isNativeShell()).toBe(true);
  });

  test("keeps same-origin routes internal and only admits external HTTPS", () => {
    expect(nativeExternalLinkPolicy("/tasks/a", "https://studio.example")).toBe("internal");
    expect(nativeExternalLinkPolicy("https://example.com", "https://studio.example")).toBe("external");
    expect(nativeExternalLinkPolicy("javascript:alert(1)", "https://studio.example")).toBe("blocked");
  });
});
