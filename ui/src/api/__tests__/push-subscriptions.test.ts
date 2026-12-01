import { afterEach, describe, expect, test } from "bun:test";
import { deletePushSubscription, getPushConfig, savePushSubscription } from "../push-subscriptions";

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
  else
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: originalLocalStorage,
    });
});

function installBrowserStubs() {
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

describe("push subscription API boundary", () => {
  test("uses the exact public config and subscription wire contracts", async () => {
    installBrowserStubs();
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      if (String(input).endsWith("/push-config")) {
        return Response.json({ enabled: true, application_server_key: "public-key" });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    await expect(getPushConfig()).resolves.toEqual({ enabled: true, applicationServerKey: "public-key" });
    await savePushSubscription({
      endpoint: "https://push.example.test/subscription",
      keys: { p256dh: "p", auth: "a" },
      hidePreview: true,
    });
    await deletePushSubscription("https://push.example.test/subscription");

    expect(calls.map((call) => [String(call.input), call.init?.method])).toEqual([
      ["/api/push-config", undefined],
      ["/api/push-subscriptions", "POST"],
      ["/api/push-subscriptions", "DELETE"],
    ]);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      endpoint: "https://push.example.test/subscription",
      keys: { p256dh: "p", auth: "a" },
      hide_preview: true,
    });
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ endpoint: "https://push.example.test/subscription" });
  });

  test("fails closed for unknown keys and inconsistent public config", async () => {
    installBrowserStubs();
    for (const body of [
      { enabled: true, application_server_key: null },
      { enabled: false, application_server_key: "not-allowed" },
      { enabled: true, application_server_key: "public", extra: true },
    ]) {
      globalThis.fetch = (async () => Response.json(body)) as typeof fetch;
      await expect(getPushConfig()).rejects.toMatchObject({ kind: "schema_mismatch" });
    }
  });
});
