import { describe, expect, test } from "bun:test";
import { loadWebPushConfigFromEnv } from "../web-push-config.ts";
import type {
  DeliveryExecutionResult,
  PushSubscriptionSnapshot,
  WebPushDeliveryStore,
  WebPushTransportResult,
} from "../web-push-delivery-store.ts";
import { createWebPushSender } from "../web-push-sender.ts";

const PUBLIC_KEY = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZI" + "IgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const PRIVATE_KEY = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"; // gitleaks:allow — published RFC 8291 test vector
const UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx" + "aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg"; // gitleaks:allow — published RFC 8291 test vector
const subscription: PushSubscriptionSnapshot = {
  id: "11111111-1111-4111-8111-111111111111",
  userId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  endpoint: "https://fcm.googleapis.com/send/fake-capability",
  p256dh: UA_PUBLIC,
  auth: AUTH,
  hidePreview: false,
};

function config() {
  return loadWebPushConfigFromEnv({
    PUSH_NOTIFICATIONS_ENABLED: "true",
    VAPID_PUBLIC_KEY: PUBLIC_KEY,
    VAPID_PRIVATE_KEY: PRIVATE_KEY,
  });
}

function resultFor(transport: WebPushTransportResult): DeliveryExecutionResult {
  if (transport.kind === "network") {
    return { outcome: "failed", statusCode: null, errorCategory: transport.category };
  }
  if (transport.status >= 200 && transport.status <= 299) {
    return { outcome: "sent", statusCode: transport.status, errorCategory: null };
  }
  if (transport.status === 404 || transport.status === 410) {
    return { outcome: "expired", statusCode: transport.status, errorCategory: `http_${transport.status}` };
  }
  return { outcome: "failed", statusCode: transport.status, errorCategory: `http_${transport.status}` };
}

function storeStub() {
  let reserves = 0;
  const reservations: unknown[] = [];
  const store: WebPushDeliveryStore = {
    recordDecision: async () => undefined,
    admitSettlement: async () => ({ kind: "admitted" }),
    settleSettlement: async () => undefined,
    reserveAttempt: async (input) => {
      reserves += 1;
      reservations.push(input);
      return {
        kind: "reserved",
        reservation: {
          deliveryId: "44444444-4444-4444-8444-444444444444",
          ...input,
        },
      };
    },
    executeReservedAttempt: async (_reservation, transport) => resultFor(await transport()),
  };
  return { store, reserves: () => reserves, reservations };
}

function input(payload = "safe payload") {
  return {
    taskId: "55555555-5555-4555-8555-555555555555",
    event: "finished" as const,
    transitionKey: "terminal-finished-v1",
    subscription,
    payload,
  };
}

async function captureError<T>(promise: Promise<T>): Promise<Error> {
  try {
    await promise;
    throw new Error("expected promise to reject");
  } catch (error) {
    if (!(error instanceof Error)) throw new Error("expected an Error rejection");
    return error;
  }
}

describe("Web Push sender", () => {
  test("pins encrypted transport headers, manual redirects, and hashed Topic", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const stub = storeStub();
    const sender = createWebPushSender({
      config: config(),
      store: stub.store,
      nowSeconds: () => 1_700_000_000,
      fetchImpl: (async (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response(null, { status: 201 });
      }) as typeof fetch,
    });
    await expect(sender.send(input())).resolves.toEqual({ outcome: "sent", statusCode: 201 });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("expected one injected fetch request");
    expect(request.url).toBe(subscription.endpoint);
    expect(request.init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(request.init.body).toBeInstanceOf(ArrayBuffer);
    const headers = request.init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers["Content-Type"]).toBe("application/octet-stream");
    expect(headers.TTL).toBe("3600");
    expect(headers.Urgency).toBe("normal");
    expect(headers.Topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(headers.Topic).not.toContain(input().taskId);
    expect(headers.Authorization).toMatch(new RegExp(`^vapid t=[^.]+\\.[^.]+\\.[A-Za-z0-9_-]+, k=${PUBLIC_KEY}$`));
  });

  test("maps the complete HTTP matrix without retry and throws only secret-free errors", async () => {
    for (const status of [200, 201, 204, 301, 307, 400, 401, 403, 404, 410, 413, 429, 500, 503]) {
      let fetches = 0;
      const stub = storeStub();
      const sender = createWebPushSender({
        config: config(),
        store: stub.store,
        fetchImpl: (async () => {
          fetches += 1;
          return new Response(null, { status });
        }) as unknown as typeof fetch,
      });
      if (status >= 200 && status <= 299) {
        await expect(sender.send(input())).resolves.toMatchObject({ outcome: "sent", statusCode: status });
      } else {
        const error = await captureError(sender.send(input()));
        expect(error.message).toContain(status === 404 || status === 410 ? "expired" : `http_${status}`);
        for (const secret of [
          subscription.endpoint,
          subscription.p256dh,
          subscription.auth,
          "safe payload",
          PRIVATE_KEY,
        ]) {
          expect(error.message).not.toContain(secret);
        }
      }
      expect(fetches).toBe(1);
    }
  });

  test("classifies timeout and network errors without retry", async () => {
    for (const mode of ["timeout", "network"] as const) {
      let fetches = 0;
      const stub = storeStub();
      const sender = createWebPushSender({
        config: config(),
        store: stub.store,
        fetchTimeoutMs: 1,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          fetches += 1;
          if (mode === "network") throw new TypeError("raw capability transport failure");
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
          throw new Error("unreachable");
        }) as unknown as typeof fetch,
      });
      const error = await captureError(sender.send(input()));
      expect(error.message).toContain(mode === "timeout" ? "timeout" : "network_error");
      expect(error.message).not.toContain(subscription.endpoint);
      expect(fetches).toBe(1);
    }
  });

  test("rejects oversized, disallowed, and malformed subscription input before reservation or fetch", async () => {
    for (const badInput of [
      input("a".repeat(3994)),
      { ...input(), subscription: { ...subscription, p256dh: Buffer.alloc(65, 4).toString("base64url") } },
      { ...input(), subscription: { ...subscription, auth: "not-base64url!" } },
      { ...input(), subscription: { ...subscription, endpoint: "http://localhost/private-capability" } },
    ]) {
      let fetches = 0;
      const stub = storeStub();
      const sender = createWebPushSender({
        config: config(),
        store: stub.store,
        fetchImpl: (async () => {
          fetches += 1;
          return new Response(null, { status: 201 });
        }) as unknown as typeof fetch,
      });
      await expect(sender.send(badInput)).rejects.toThrow();
      expect(stub.reserves()).toBe(0);
      expect(fetches).toBe(0);
    }
  });

  test("keeps preview preference and payload caller-owned per subscription snapshot", async () => {
    const stub = storeStub();
    const sender = createWebPushSender({
      config: config(),
      store: stub.store,
      fetchImpl: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });
    const hidden = {
      ...subscription,
      id: "66666666-6666-4666-8666-666666666666",
      endpoint: "https://web.push.apple.com/fake-hidden-capability",
      hidePreview: true,
    };

    await sender.send({ ...input("Detailed preview"), transitionKey: "visible", subscription });
    await sender.send({ ...input("New activity"), transitionKey: "hidden", subscription: hidden });

    expect(stub.reservations).toEqual([
      expect.objectContaining({
        transitionKey: "visible",
        subscription: expect.objectContaining({ hidePreview: false }),
      }),
      expect.objectContaining({
        transitionKey: "hidden",
        subscription: expect.objectContaining({ hidePreview: true }),
      }),
    ]);
    expect(JSON.stringify(stub.reservations)).not.toContain("Detailed preview");
    expect(JSON.stringify(stub.reservations)).not.toContain("New activity");
  });
});
