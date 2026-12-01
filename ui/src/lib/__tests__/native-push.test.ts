import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import {
  enableNativePushIdentity,
  getNativePushAvailability,
  NativePushRegistrationError,
  nativeMessaging,
  notificationActionRoute,
  ONE_SIGNAL_APP_ID,
  oneSignalSubscriptionIdFromState,
  reconcileNativePushTokenForExplicitEnable,
  reconcileNativePushTokenValue,
  resetNativePushCoordinatorsForTest,
  retireNativePushIdentity,
  tokenFromPayload,
} from "../native-push";
import { openIOSSettings } from "../runtime-platform";

installStoragePolyfills();

const originalGlobals = {
  window: (globalThis as Record<string, unknown>).window,
  document: (globalThis as Record<string, unknown>).document,
};

beforeEach(() => {
  const { window: testWindow } = parseHTML("<!doctype html><html></html>");
  Object.assign(globalThis, { window: testWindow, document: testWindow.document });
});

afterEach(() => {
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  resetNativePushCoordinatorsForTest();
  // Other lib suites assume a window-less runtime; do not leak this DOM into them.
  for (const [key, value] of Object.entries(originalGlobals)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = value;
  }
});

describe("native push boundary", () => {
  test("admits only a ready OneSignal subscription with a canonical UUID and native token", () => {
    const ready = {
      permission: true,
      optedIn: true,
      id: "A4C0CF53-3ED7-4B41-8C31-7B971A6896D2",
      token: "native-apns-token",
    };
    expect(oneSignalSubscriptionIdFromState(ready)).toBe("a4c0cf53-3ed7-4b41-8c31-7b971a6896d2");
    expect(oneSignalSubscriptionIdFromState({ ...ready, permission: false })).toBeNull();
    expect(oneSignalSubscriptionIdFromState({ ...ready, optedIn: false })).toBeNull();
    expect(oneSignalSubscriptionIdFromState({ ...ready, id: "not-a-uuid" })).toBeNull();
    expect(oneSignalSubscriptionIdFromState({ ...ready, token: "  " })).toBeNull();
  });

  test("accepts backend-compatible token values without rewriting their wire value", () => {
    expect(tokenFromPayload({ token: " token-a " })).toBe(" token-a ");
    expect(tokenFromPayload({ token: "  " })).toBeNull();
    expect(tokenFromPayload({ token: "é".repeat(2049) })).toBeNull();
  });

  test("extracts only a string notification route from untyped native actions", () => {
    expect(notificationActionRoute({ notification: { additionalData: { route: "/tasks/task-1" } } })).toBe(
      "/tasks/task-1",
    );
    expect(notificationActionRoute({ notification: { data: { route: "/tasks/forged" } } })).toBeNull();
    expect(notificationActionRoute({ route: 4 })).toBeNull();
    expect(notificationActionRoute(undefined)).toBeNull();
  });

  test("fails closed for malformed permission results", async () => {
    expect(
      await getNativePushAvailability({
        checkPermissions: async () => ({ receive: "unknown" }),
      } as never),
    ).toBe("unavailable");
  });

  test("opens Settings only through the validated compiled method and reports failures", async () => {
    expect(await openIOSSettings()).toBe(false);
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      Capacitor: { Plugins: { AwesomicShell: { openIOSSettings: async () => undefined } } },
    });
    expect(await openIOSSettings()).toBe(true);
    window.Capacitor = { Plugins: { AwesomicShell: { openIOSSettings: async () => Promise.reject(new Error("no")) } } };
    expect(await openIOSSettings()).toBe(false);
  });

  test("initializes the compiled OneSignal bridge behind consent before any read", async () => {
    const calls: string[] = [];
    const plugin = {
      setConsentRequired: async ({ required }: { required: boolean }) => calls.push(`required:${required}`),
      initialize: async ({ appId }: { appId: string }) => calls.push(`initialize:${appId}`),
      setConsentGiven: async ({ granted }: { granted: boolean }) => calls.push(`given:${granted}`),
      getPermission: async () => ({ permission: false }),
      canRequestPermission: async () => ({ canRequest: true }),
      requestPermission: async () => ({ permission: true }),
      getPushSubscriptionId: async () => ({ id: null }),
      getPushSubscriptionToken: async () => ({ token: null }),
      getPushSubscriptionOptedIn: async () => ({ optedIn: false }),
      optInPushSubscription: async () => {},
      optOutPushSubscription: async () => {},
      addListener: () => ({ remove() {} }),
    };
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "OneSignalCapacitor", version: 1 }] },
      Capacitor: { Plugins: { OneSignalCapacitor: plugin } },
      ["Push" + "Notifications"]: {
        addListener() {
          throw new Error("legacy bridge must not run");
        },
      },
    });
    const messaging = nativeMessaging();
    expect(messaging).not.toBeNull();
    await expect(messaging?.checkPermissions()).resolves.toEqual({ receive: "prompt" });
    const initialized = ONE_SIGNAL_APP_ID ? [`initialize:${ONE_SIGNAL_APP_ID}`] : [];
    expect(calls).toEqual(["required:true", ...initialized]);
    await messaging?.grantConsent();
    expect(calls).toEqual(["required:true", ...initialized, "given:true"]);
  });

  test("observes and removes both OneSignal subscription readiness inputs", async () => {
    const events: string[] = [];
    const removed: string[] = [];
    const plugin = {
      setConsentRequired: async () => {},
      initialize: async () => {},
      setConsentGiven: async () => {},
      getPermission: async () => ({ permission: true }),
      canRequestPermission: async () => ({ canRequest: false }),
      requestPermission: async () => ({ permission: true }),
      getPushSubscriptionId: async () => ({ id: "44444444-4444-4444-8444-444444444444" }),
      getPushSubscriptionToken: async () => ({ token: "native-token" }),
      getPushSubscriptionOptedIn: async () => ({ optedIn: true }),
      optInPushSubscription: async () => {},
      optOutPushSubscription: async () => {},
      addListener: (event: string) => {
        events.push(event);
        return { remove: () => removed.push(event) };
      },
    };
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "OneSignalCapacitor", version: 1 }] },
      Capacitor: { Plugins: { OneSignalCapacitor: plugin } },
    });

    const handle = await nativeMessaging()?.addListener("pushSubscriptionChange", () => {});
    expect(events).toEqual(["pushSubscriptionChange", "permissionChange"]);
    await handle?.remove();
    expect(removed).toEqual(["pushSubscriptionChange", "permissionChange"]);
  });

  test("captures validity per exported reconciliation caller without mutating another queued operation", async () => {
    const requests: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(String(init?.body));
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    try {
      const first = reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      const second = reconcileNativePushTokenValue(identity, "token-b", true, () => true);
      await Promise.all([first, second]);
      expect(requests).toContain('{"token":"token-a","hide_preview":false}');
      expect(requests).toContain('{"token":"token-b","hide_preview":true}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable installs its token listener before reading and binds the first immediate token", async () => {
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      calls.push(`bind:${String(init?.body)}`);
      return new Response(null, { status: 204 });
    };
    const plugin = {
      addListener: (_event: string, _callback: (payload: unknown) => void) => {
        calls.push("listen");
        return { remove: () => calls.push("remove") };
      },
      getToken: async () => {
        calls.push("getToken");
        return { token: "immediate-token" };
      },
    };
    try {
      await expect(
        reconcileNativePushTokenForExplicitEnable(
          { userId: "user-a", accessGeneration: 1 },
          plugin as never,
          false,
          () => true,
          new AbortController().signal,
        ),
      ).resolves.toBe(true);
      expect(calls).toEqual(["listen", "getToken", "remove", 'bind:{"token":"immediate-token","hide_preview":false}']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable accepts a delayed valid event when getToken hangs", async () => {
    let emit: ((payload: unknown) => void) | undefined;
    let removed = 0;
    const requests: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(String(init?.body));
      return new Response(null, { status: 204 });
    };
    const plugin = {
      addListener: (_event: string, callback: (payload: unknown) => void) => {
        emit = callback;
        return { remove: () => removed++ };
      },
      getToken: () => new Promise<never>(() => {}),
    };
    try {
      const result = reconcileNativePushTokenForExplicitEnable(
        { userId: "user-a", accessGeneration: 1 },
        plugin as never,
        true,
        () => true,
        new AbortController().signal,
        1_000,
      );
      emit?.({ token: "   " });
      emit?.({ token: "event-token" });
      await expect(result).resolves.toBe(true);
      expect(requests).toEqual(['{"token":"event-token","hide_preview":true}']);
      expect(removed).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable binds only the first valid token when the other source settles later", async () => {
    let emit: ((payload: unknown) => void) | undefined;
    let resolveToken: ((payload: { token: string }) => void) | undefined;
    const requests: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(String(init?.body));
      return new Response(null, { status: 204 });
    };
    const plugin = {
      addListener: (_event: string, callback: (payload: unknown) => void) => {
        emit = callback;
        return { remove() {} };
      },
      getToken: () =>
        new Promise<{ token: string }>((resolve) => {
          resolveToken = resolve;
        }),
    };
    try {
      const result = reconcileNativePushTokenForExplicitEnable(
        { userId: "user-a", accessGeneration: 1 },
        plugin as never,
        false,
        () => true,
        new AbortController().signal,
        1_000,
      );
      emit?.({ token: "event-winner" });
      resolveToken?.({ token: "immediate-loser" });
      await expect(result).resolves.toBe(true);
      await Promise.resolve();
      expect(requests).toEqual(['{"token":"event-winner","hide_preview":false}']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable preserves a rejected or invalid immediate read while allowing a valid event to win", async () => {
    for (const getToken of [async () => Promise.reject(new Error("APNs not ready")), async () => ({ token: "" })]) {
      resetNativePushCoordinatorsForTest();
      let emit: ((payload: unknown) => void) | undefined;
      const plugin = {
        addListener: (_event: string, callback: (payload: unknown) => void) => {
          emit = callback;
          return { remove() {} };
        },
        getToken,
      };
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response(null, { status: 204 });
      try {
        const result = reconcileNativePushTokenForExplicitEnable(
          { userId: "user-a", accessGeneration: 1 },
          plugin as never,
          false,
          () => true,
          new AbortController().signal,
          1_000,
        );
        await Promise.resolve();
        emit?.({ token: "event-token" });
        await expect(result).resolves.toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  });

  test("explicit enable aborts without binding and removes a listener whose registration resolves late", async () => {
    let resolveHandle: ((handle: { remove: () => void }) => void) | undefined;
    let removed = 0;
    let bindCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      bindCount++;
      return new Response(null, { status: 204 });
    };
    const plugin = {
      addListener: () =>
        new Promise<{ remove: () => void }>((resolve) => {
          resolveHandle = resolve;
        }),
      getToken: () => new Promise<never>(() => {}),
    };
    const controller = new AbortController();
    try {
      const result = reconcileNativePushTokenForExplicitEnable(
        { userId: "user-a", accessGeneration: 1 },
        plugin as never,
        false,
        () => true,
        controller.signal,
        1_000,
      );
      controller.abort();
      await expect(result).resolves.toBe(false);
      resolveHandle?.({ remove: () => removed++ });
      await Promise.resolve();
      await Promise.resolve();
      expect(removed).toBe(1);
      expect(bindCount).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable exposes a stable friendly timeout and contains late token and listener settlements", async () => {
    let resolveToken: ((payload: { token: string }) => void) | undefined;
    let resolveHandle: ((handle: { remove: () => Promise<void> }) => void) | undefined;
    let removed = 0;
    let bindCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      bindCount++;
      return new Response(null, { status: 204 });
    };
    const plugin = {
      addListener: () =>
        new Promise<{ remove: () => Promise<void> }>((resolve) => {
          resolveHandle = resolve;
        }),
      getToken: () =>
        new Promise<{ token: string }>((resolve) => {
          resolveToken = resolve;
        }),
    };
    try {
      const result = reconcileNativePushTokenForExplicitEnable(
        { userId: "user-a", accessGeneration: 1 },
        plugin as never,
        false,
        () => true,
        new AbortController().signal,
        5,
      );
      await expect(result).rejects.toMatchObject({
        name: "NativePushRegistrationError",
        code: "native_push_registration_failed",
        reason: "token_read_timed_out",
        message: "This phone allowed notifications, but this device did not finish registering. Please try again.",
      });
      resolveToken?.({ token: "too-late" });
      resolveHandle?.({
        remove: async () => {
          removed++;
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(removed).toBe(1);
      expect(bindCount).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable sanitizes a rejected first token read when the final timeout wins", async () => {
    const plugin = {
      addListener: () => ({ remove() {} }),
      getToken: async () => {
        throw new Error("private APNs detail with token-like-secret");
      },
    };

    const result = reconcileNativePushTokenForExplicitEnable(
      { userId: "user-a", accessGeneration: 1 },
      plugin as never,
      false,
      () => true,
      new AbortController().signal,
      5,
    );
    try {
      await result;
      throw new Error("expected native registration failure");
    } catch (error) {
      expect(error).toBeInstanceOf(NativePushRegistrationError);
      expect(error).toMatchObject({
        code: "native_push_registration_failed",
        reason: "token_read_rejected",
      });
      expect(String(error)).not.toContain("private APNs detail");
      expect(String(error)).not.toContain("token-like-secret");
    }
  });

  test("keeps a retired identity tombstoned through server and plugin deletion until explicit enable", async () => {
    const requests: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(`${init?.method}:${init?.body}`);
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    const plugin = { getToken: async () => ({ token: "token-a" }), deleteToken: async () => {} } as never;
    try {
      await reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      await retireNativePushIdentity(identity, plugin);
      await expect(
        Promise.resolve().then(() => reconcileNativePushTokenValue(identity, "rotated", false, () => true)),
      ).rejects.toThrow("retired");
      expect(requests).not.toContain('POST:{"token":"rotated","hide_preview":false}');
      await enableNativePushIdentity(identity);
      await expect(reconcileNativePushTokenValue(identity, "rotated", false, () => true)).resolves.toBe(true);
      expect(requests).toContain('POST:{"token":"rotated","hide_preview":false}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("joins concurrent retirement callers until their single authoritative deletion completes", async () => {
    const requests: string[] = [];
    let releaseDelete: (() => void) | undefined;
    let markDeleteStarted: (() => void) | undefined;
    const deleteStarted = new Promise<void>((resolve) => (markDeleteStarted = resolve));
    const deletion = new Promise<Response>(
      (resolve) => (releaseDelete = () => resolve(new Response(null, { status: 204 }))),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(`${init?.method}:${init?.body}`);
      if (init?.method === "DELETE") {
        markDeleteStarted?.();
        return deletion;
      }
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    const plugin = { getToken: async () => ({ token: "token-a" }), deleteToken: async () => {} } as never;
    try {
      await reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      const first = retireNativePushIdentity(identity, plugin);
      await deleteStarted;
      const second = retireNativePushIdentity(identity, plugin);
      let firstSettled = false;
      let secondSettled = false;
      void first.finally(() => (firstSettled = true));
      void second.finally(() => (secondSettled = true));
      await Promise.resolve();
      expect(first).toBe(second);
      expect(firstSettled).toBe(false);
      expect(secondSettled).toBe(false);
      expect(requests.filter((request) => request.startsWith("DELETE:"))).toHaveLength(1);
      releaseDelete?.();
      await Promise.all([first, second]);
      expect(firstSettled).toBe(true);
      expect(secondSettled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("retries failed authoritative retirement without allowing a rebind between attempts", async () => {
    const requests: string[] = [];
    let failDeletion = true;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(`${init?.method}:${init?.body}`);
      if (init?.method === "DELETE" && failDeletion) {
        failDeletion = false;
        throw new Error("offline");
      }
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    const plugin = { getToken: async () => ({ token: "token-a" }), deleteToken: async () => {} } as never;
    try {
      await reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      const firstRetirement = retireNativePushIdentity(identity, plugin);
      const joinedRetirement = retireNativePushIdentity(identity, plugin);
      expect(firstRetirement).toBe(joinedRetirement);
      await expect(Promise.all([firstRetirement, joinedRetirement])).rejects.toThrow("offline");
      await expect(reconcileNativePushTokenValue(identity, "rotated", false, () => true)).rejects.toThrow("retired");
      await expect(enableNativePushIdentity(identity)).rejects.toThrow("retirement is incomplete");
      expect(requests.filter((request) => request.startsWith("POST:"))).toEqual([
        'POST:{"token":"token-a","hide_preview":false}',
      ]);
      await expect(retireNativePushIdentity(identity, plugin)).resolves.toBeUndefined();
      expect(requests.filter((request) => request.startsWith("DELETE:"))).toHaveLength(2);
      await enableNativePushIdentity(identity);
      await expect(reconcileNativePushTokenValue(identity, "rotated", false, () => true)).resolves.toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("invalidates the native token after a server retirement failure by default", async () => {
    const requests: string[] = [];
    let failDeletion = true;
    const nativeDeletes: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(`${init?.method}:${init?.body}`);
      if (init?.method === "DELETE" && failDeletion) {
        failDeletion = false;
        throw new Error("server offline");
      }
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    const plugin = {
      getToken: async () => ({ token: "token-a" }),
      deleteToken: () => {
        nativeDeletes.push("sync");
        throw new Error("native bridge unavailable");
      },
    };
    try {
      await reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      await expect(retireNativePushIdentity(identity, plugin as never)).rejects.toThrow("server offline");
      expect(nativeDeletes).toEqual(["sync"]);
      await expect(reconcileNativePushTokenValue(identity, "rotated", false, () => true)).rejects.toThrow("retired");

      plugin.deleteToken = async () => {
        nativeDeletes.push("async");
        throw new Error("native bridge unavailable");
      };
      await expect(retireNativePushIdentity(identity, plugin as never)).resolves.toBeUndefined();
      expect(nativeDeletes).toEqual(["sync", "async"]);
      expect(requests.filter((request) => request.startsWith("DELETE:"))).toHaveLength(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("preserves the native token on server failure only when explicitly requested", async () => {
    const nativeDeletes: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "DELETE") throw new Error("server offline");
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    const plugin = {
      getToken: async () => ({ token: "token-a" }),
      deleteToken: async () => {
        nativeDeletes.push("native-delete");
      },
    } as never;
    try {
      await reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      await expect(retireNativePushIdentity(identity, plugin, { preserveClientOnServerFailure: true })).rejects.toThrow(
        "server offline",
      );
      expect(nativeDeletes).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("explicit enable waits for successful retirement before reopening an identity", async () => {
    const requests: string[] = [];
    let releaseDelete: (() => void) | undefined;
    let markDeleteStarted: (() => void) | undefined;
    const deleteStarted = new Promise<void>((resolve) => (markDeleteStarted = resolve));
    const deletion = new Promise<Response>(
      (resolve) => (releaseDelete = () => resolve(new Response(null, { status: 204 }))),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      requests.push(`${init?.method}:${init?.body}`);
      if (init?.method === "DELETE") {
        markDeleteStarted?.();
        return deletion;
      }
      return new Response(null, { status: 204 });
    };
    const identity = { userId: "user-a", accessGeneration: 1 };
    const plugin = { getToken: async () => ({ token: "token-a" }), deleteToken: async () => {} } as never;
    try {
      await reconcileNativePushTokenValue(identity, "token-a", false, () => true);
      const retirement = retireNativePushIdentity(identity, plugin);
      await deleteStarted;
      const enable = enableNativePushIdentity(identity);
      await expect(reconcileNativePushTokenValue(identity, "rotated", false, () => true)).rejects.toThrow("retired");
      expect(requests.filter((request) => request.startsWith("POST:"))).toHaveLength(1);
      releaseDelete?.();
      await Promise.all([retirement, enable]);
      await expect(reconcileNativePushTokenValue(identity, "rotated", false, () => true)).resolves.toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
