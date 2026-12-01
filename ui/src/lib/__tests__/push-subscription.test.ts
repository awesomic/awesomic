import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanupPushBeforeLogout,
  decodeApplicationServerKey,
  getPushAvailability,
  normalizePushRoute,
  subscribeToPush,
  unsubscribeFromPush,
  validateApplicationServerKey,
} from "../push-subscription";

const PUBLIC_KEY = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZI" + "IgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const originalFetch = globalThis.fetch;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete (globalThis as Record<string, unknown>)[name];
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreGlobal("window", originalWindow);
  restoreGlobal("navigator", originalNavigator);
  restoreGlobal("Notification", originalNotification);
  restoreGlobal("localStorage", originalLocalStorage);
});

function installPushBrowser(getRegistration: () => Promise<unknown>) {
  const notification = { permission: "granted" };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      PushManager: class PushManager {},
      Notification: notification,
      location: { origin: "https://studio.example.test" },
    },
  });
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: notification });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      serviceWorker: {
        getRegistration,
        get ready() {
          return getRegistration();
        },
        register: () => {
          throw new Error("availability must never register a worker");
        },
      },
    },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    },
  });
}

describe("push subscription helpers", () => {
  test("accepts only a canonical uncompressed 65-byte browser public key", () => {
    expect(decodeApplicationServerKey(PUBLIC_KEY)).toHaveLength(65);
    // The alternate final sextet decodes to the same bytes, but is not a
    // canonical unpadded base64url representation.
    expect(decodeApplicationServerKey(`${PUBLIC_KEY.slice(0, -1)}9`)).toBeNull();
    expect(decodeApplicationServerKey("not-base64url=")).toBeNull();
    expect(decodeApplicationServerKey("AQ")).toBeNull();
  });

  test("rejects an off-curve point before service-worker registration", async () => {
    const offCurve = btoa(String.fromCharCode(4, ...new Array(64).fill(0)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(await validateApplicationServerKey(offCurve)).toBeNull();
  });

  test("normalizes navigation to same-origin routes only", () => {
    const origin = "https://studio.example.test";
    expect(normalizePushRoute("/tasks/a%20b?view=chat#latest", origin)).toBe("/tasks/a%20b?view=chat#latest");
    expect(normalizePushRoute("https://evil.example.test/steal", origin)).toBe("/tasks");
    expect(normalizePushRoute("%%%", origin)).toBe("/tasks");
    expect(normalizePushRoute(null, origin)).toBe("/tasks");
  });

  test("cleans the server/browser subscription before auth logout, even after cleanup failure", async () => {
    const order: string[] = [];
    await cleanupPushBeforeLogout(
      async () => {
        order.push("cleanup");
        throw new Error("offline");
      },
      async () => order.push("logout"),
    );
    expect(order).toEqual(["cleanup", "logout"]);
  });

  test("packaged ToDesktop apps do not use browser Web Push", async () => {
    let existingWorkerCalls = 0;
    installPushBrowser(async () => {
      existingWorkerCalls += 1;
      return undefined;
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        ...globalThis.window,
        todesktop: {},
        PushManager: class PushManager {},
        Notification: { permission: "granted" },
      },
    });
    await expect(getPushAvailability()).resolves.toBe("unsupported");
    await expect(subscribeToPush(false)).rejects.toThrow(/not supported/);
    expect(existingWorkerCalls).toBe(0);
  });

  test("settings fails closed for disabled, malformed, and unavailable config without registering or prompting", async () => {
    let existingWorkerCalls = 0;
    installPushBrowser(async () => {
      existingWorkerCalls += 1;
      return undefined;
    });
    for (const body of [
      { enabled: false, application_server_key: null },
      { enabled: true, application_server_key: "bad-key" },
    ]) {
      globalThis.fetch = (async () => Response.json(body)) as typeof fetch;
      await expect(getPushAvailability()).resolves.toBe("unavailable");
    }
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await expect(getPushAvailability()).resolves.toBe("unavailable");
    expect(existingWorkerCalls).toBe(0);
  });

  test("settings reads a valid config and existing subscription without worker registration", async () => {
    installPushBrowser(async () => ({ pushManager: { getSubscription: async () => ({ endpoint: "existing" }) } }));
    globalThis.fetch = (async () =>
      Response.json({ enabled: true, application_server_key: PUBLIC_KEY })) as typeof fetch;
    await expect(getPushAvailability()).resolves.toBe("subscribed");
  });

  test("subscribes only after valid config and leaves a failed POST retryable", async () => {
    const order: string[] = [];
    let active = false;
    const subscription = {
      toJSON: () => ({ endpoint: "https://push.example.test/sub", keys: { p256dh: "p", auth: "a" } }),
    };
    const worker = {
      pushManager: {
        subscribe: async () => {
          expect(active).toBe(true);
          order.push("subscribe");
          return subscription;
        },
      },
    };
    installPushBrowser(async () => {
      active = true;
      order.push("ready");
      return worker;
    });
    (navigator.serviceWorker.register as unknown as () => Promise<unknown>) = async () => {
      order.push("register");
      return worker;
    };
    let postAttempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/push-config")) {
        order.push("config");
        return Response.json({ enabled: true, application_server_key: PUBLIC_KEY });
      }
      order.push("post");
      postAttempts += 1;
      return postAttempts === 1 ? new Response("no", { status: 500 }) : new Response(null, { status: 204 });
    }) as typeof fetch;
    await expect(subscribeToPush(false)).rejects.toThrow();
    await expect(subscribeToPush(false)).resolves.toBeUndefined();
    expect(order).toEqual([
      "config",
      "register",
      "ready",
      "subscribe",
      "post",
      "config",
      "register",
      "ready",
      "subscribe",
      "post",
    ]);
  });

  test("unsubscribes the browser even when authoritative server retirement fails by default", async () => {
    const order: string[] = [];
    const subscription = {
      endpoint: "https://push.example.test/sub",
      unsubscribe: async () => {
        order.push("browser-unsubscribe");
        return true;
      },
    };
    installPushBrowser(async () => ({ pushManager: { getSubscription: async () => subscription } }));
    globalThis.fetch = (async () => {
      order.push("server-delete");
      throw new Error("offline");
    }) as typeof fetch;
    await expect(unsubscribeFromPush()).resolves.toEqual({ serverDeleted: false, browserUnsubscribed: true });
    expect(order).toEqual(["server-delete", "browser-unsubscribe"]);
  });

  test("preserves the browser subscription on server failure only when explicitly requested", async () => {
    const order: string[] = [];
    const subscription = {
      endpoint: "https://push.example.test/sub",
      unsubscribe: async () => {
        order.push("browser-unsubscribe");
        return true;
      },
    };
    installPushBrowser(async () => ({ pushManager: { getSubscription: async () => subscription } }));
    globalThis.fetch = (async () => {
      order.push("server-delete");
      throw new Error("offline");
    }) as typeof fetch;

    await expect(unsubscribeFromPush({ preserveClientOnServerFailure: true })).resolves.toEqual({
      serverDeleted: false,
      browserUnsubscribed: false,
    });
    expect(order).toEqual(["server-delete"]);
  });
});
