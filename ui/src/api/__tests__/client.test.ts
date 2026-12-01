/**
 * client.ts coverage — auth header injection, body serialization, error
 * mapping, 204 / JSON happy path, plus timeout + exponential-backoff retry +
 * Idempotency-Key injection + caller-abort propagation. Mocks globalThis.fetch
 * so each scenario is deterministic and hits no network. Retry-timing tests
 * use real delays (300 / 900 / 2700ms).
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { EXTERNAL_SERVICE_TIMEOUT_CODE as WORKER_EXTERNAL_SERVICE_TIMEOUT_CODE } from "../../../../worker-engine/src/shared/errors.ts";
import { installFakeTimers } from "../../test-utils/fake-timers";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { ApiError, EXTERNAL_SERVICE_TIMEOUT_CODE, request } = await import("../client");
const { apiNetworkBackoff, apiPathBackoff } = await import("../../lib/api-network-backoff");
const { STORAGE_KEYS } = await import("../../lib/storage-keys");

afterEach(() => {
  apiNetworkBackoff.reset();
  apiPathBackoff.reset();
});

interface Captured {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: RequestCredentials | undefined;
}

function mockFetch(response: Partial<Response> & { json?: () => Promise<unknown> }): {
  captures: Captured[];
  restore: () => void;
} {
  const captures: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body as string | undefined,
      credentials: init?.credentials,
    });
    return Promise.resolve({
      ok: response.ok ?? true,
      status: response.status ?? 200,
      json: response.json ?? (() => Promise.resolve({})),
      ...response,
    } as Response);
  }) as unknown as typeof fetch;
  return { captures, restore: () => (globalThis.fetch = original) };
}

describe("request — auth header injection", () => {
  beforeEach(() => globalThis.localStorage.clear());

  it("omits Authorization when no token is stored", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({ ok: true }) });
    await request("/ping");
    expect(captures[0]?.headers.Authorization).toBeUndefined();
    expect(captures[0]?.headers["Content-Type"]).toBe("application/json");
    restore();
  });

  it("injects Bearer token when stored in localStorage", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "abc123");
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    await request("/ping");
    expect(captures[0]?.headers.Authorization).toBe("Bearer abc123");
    restore();
  });

  it("always sends credentials: 'include' (cookie-based sessions)", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    await request("/ping");
    expect(captures[0]?.credentials).toBe("include");
    restore();
  });

  it("allows per-call header override without dropping Content-Type", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    await request("/ping", { headers: { "X-Custom": "yes" } });
    expect(captures[0]?.headers["X-Custom"]).toBe("yes");
    expect(captures[0]?.headers["Content-Type"]).toBe("application/json");
    restore();
  });
});

describe("request — body serialization", () => {
  afterEach(() => globalThis.localStorage.clear());

  it("serializes a plain object body via JSON.stringify", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    await request("/echo", { method: "POST", body: { hello: "world", n: 1 } });
    expect(captures[0]?.body).toBe(JSON.stringify({ hello: "world", n: 1 }));
    restore();
  });

  it("passes through string bodies untouched", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    await request("/echo", { method: "POST", body: "raw-string" });
    expect(captures[0]?.body).toBe("raw-string");
    restore();
  });

  it("passes through non-plain objects (FormData etc.) without JSON-stringifying", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    const fd = new FormData();
    fd.append("x", "y");
    await request("/upload", { method: "POST", body: fd });
    // FormData is not a plain object, so it should be forwarded unchanged (not stringified to "[object FormData]").
    expect(captures[0]?.body).toBe(fd);
    restore();
  });

  it("leaves undefined body alone (GET requests)", async () => {
    const { captures, restore } = mockFetch({ ok: true, json: () => Promise.resolve({}) });
    await request("/ping");
    expect(captures[0]?.body).toBeUndefined();
    restore();
  });
});

describe("request — response handling", () => {
  it("parses a 200 JSON response into the returned value", async () => {
    const { restore } = mockFetch({ ok: true, status: 200, json: () => Promise.resolve({ hello: "world" }) });
    const out = await request<{ hello: string }>("/ping");
    expect(out).toEqual({ hello: "world" });
    restore();
  });

  it("returns undefined on HTTP 204 without calling res.json()", async () => {
    let called = false;
    const { restore } = mockFetch({
      ok: true,
      status: 204,
      json: () => {
        called = true;
        return Promise.resolve(null);
      },
    });
    const out = await request<undefined>("/delete");
    expect(out).toBeUndefined();
    expect(called).toBe(false);
    restore();
  });
});

describe("request — error mapping", () => {
  it("throws ApiError on 401 with the server message when present", async () => {
    const { restore } = mockFetch({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ message: "Unauthorized" }),
    });
    try {
      await request("/secret", { retry: false });
      throw new Error("should not reach");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const e = err as ApiError;
      expect(e.status).toBe(401);
      expect(e.message).toBe("Unauthorized");
      expect(e.body).toEqual({ message: "Unauthorized" });
    }
    restore();
  });

  it("throws ApiError on 403 with a generic message when the server body has no message field", async () => {
    const { restore } = mockFetch({ ok: false, status: 403, json: () => Promise.resolve({ code: "forbidden" }) });
    try {
      await request("/admin", { retry: false });
      throw new Error("should not reach");
    } catch (err) {
      const e = err as ApiError;
      expect(e.status).toBe(403);
      expect(e.message).toBe("API error 403");
    }
    restore();
  });

  it("throws ApiError with a null body when the error response is not valid JSON", async () => {
    const { restore } = mockFetch({
      ok: false,
      status: 500,
      json: () => Promise.reject(new SyntaxError("bad json")),
    });
    try {
      await request("/boom", { retry: false });
      throw new Error("should not reach");
    } catch (err) {
      const e = err as ApiError;
      expect(e.status).toBe(500);
      expect(e.body).toBeNull();
      expect(e.message).toBe("API error 500");
    }
    restore();
  });

  it("preserves the ApiError name so instanceof checks work across bundles", async () => {
    const { restore } = mockFetch({ ok: false, status: 404, json: () => Promise.resolve(null) });
    try {
      await request("/missing", { retry: false });
      throw new Error("should not reach");
    } catch (err) {
      expect((err as Error).name).toBe("ApiError");
    }
    restore();
  });
});

// ---------------------------------------------------------------------------
// Timeout + retry + Idempotency-Key coverage (feat/ui-api-timeout-retry #191)
// ---------------------------------------------------------------------------

interface Capture {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

function captureFetch(responder: (attempt: number, init: RequestInit) => Promise<Response> | Response) {
  const captures: Capture[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    captures.push({ url, init: init ?? {}, headers });
    return Promise.resolve(responder(captures.length - 1, init ?? {}));
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

/** A 5xx the Studio API itself answered: JSON body, JSON content type. */
function appErrorResponse(status: number): Response {
  return {
    ok: false,
    status,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: () => Promise.resolve({ error: "BillingUnavailable" }),
  } as unknown as Response;
}

function gatewayErrorResponse(status: number): Response {
  return {
    ok: false,
    status,
    headers: new Headers({ "Content-Type": "text/html" }),
    json: () => Promise.reject(new SyntaxError("Unexpected token <")),
  } as unknown as Response;
}

describe("api/client request — timeout + retry + idempotency", () => {
  const originalFetch = globalThis.fetch;
  let fakeTimers: ReturnType<typeof installFakeTimers> | null = null;

  function enableFakeTimers(): ReturnType<typeof installFakeTimers> {
    fakeTimers = installFakeTimers();
    return fakeTimers;
  }

  async function waitForTimer(timers: ReturnType<typeof installFakeTimers>, delay: number): Promise<void> {
    for (let index = 0; index < 40; index += 1) {
      if (timers.nextDelay() === delay) return;
      // Let Bun settle the fetch promise without advancing the fake clock.
      await Bun.sleep(0);
    }
    throw new Error(`Expected a ${delay}ms timer, found ${timers.nextDelay()}ms instead`);
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
    fakeTimers?.restore();
    fakeTimers = null;
  });

  it("injects Idempotency-Key for non-GET methods", async () => {
    const h = captureFetch(() => jsonResponse(200, {}));
    globalThis.fetch = h.fetchMock;

    await request("/x", { method: "POST", body: { a: 1 } });

    expect(h.captures[0].headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("does NOT inject Idempotency-Key for GET", async () => {
    const h = captureFetch(() => jsonResponse(200, {}));
    globalThis.fetch = h.fetchMock;

    await request("/x");

    expect(h.captures[0].headers["Idempotency-Key"]).toBeUndefined();
  });

  it("reuses caller-provided Idempotency-Key (does not overwrite)", async () => {
    const h = captureFetch(() => jsonResponse(200, {}));
    globalThis.fetch = h.fetchMock;

    await request("/x", { method: "POST", headers: { "Idempotency-Key": "caller-key" } });

    expect(h.captures[0].headers["Idempotency-Key"]).toBe("caller-key");
  });

  it("retries on 500, succeeds on 2nd attempt (same Idempotency-Key across retries)", async () => {
    const h = captureFetch((attempt) =>
      attempt === 0 ? jsonResponse(500, { error: "boom" }) : jsonResponse(200, { ok: true }),
    );
    globalThis.fetch = h.fetchMock;

    const timers = enableFakeTimers();
    const pending = request<{ ok: boolean }>("/flaky", { method: "POST", body: {} });
    await waitForTimer(timers, 300);
    timers.advanceBy(300);
    const result = await pending;

    expect(result).toEqual({ ok: true });
    expect(h.captures).toHaveLength(2);
    expect(h.captures[0].headers["Idempotency-Key"]).toBe(h.captures[1].headers["Idempotency-Key"]);
  }, 10_000);

  it("coalesces simultaneous GET retries behind one recovery probe", async () => {
    const callsByUrl = new Map<string, number>();
    let releaseProbe: ((response: Response) => void) | undefined;
    const probeResponse = new Promise<Response>((resolve) => {
      releaseProbe = resolve;
    });
    let retryCalls = 0;
    const fn = mock((url: string) => {
      const calls = callsByUrl.get(url) ?? 0;
      callsByUrl.set(url, calls + 1);
      if (calls === 0) return Promise.resolve(jsonResponse(502, { error: "unavailable" }));
      retryCalls += 1;
      if (retryCalls === 1) return probeResponse;
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    globalThis.fetch = fn;

    const timers = enableFakeTimers();
    const pending = Promise.all([
      request("/tasks"),
      request("/projects/project-1/files"),
      request("/agent/sessions/session-1"),
    ]);
    for (let index = 0; index < 40 && timers.nextDelay() === null; index += 1) await Bun.sleep(0);
    const retryDelay = timers.nextDelay();
    expect(retryDelay).not.toBeNull();
    expect(retryDelay as number).toBeGreaterThanOrEqual(240);
    expect(retryDelay as number).toBeLessThanOrEqual(360);
    timers.advanceBy(retryDelay as number);
    await Bun.sleep(0);
    expect([...callsByUrl.values()].reduce((sum, calls) => sum + calls, 0)).toBe(4);

    releaseProbe?.(jsonResponse(200, { ok: true }));
    await pending;

    expect([...callsByUrl.values()]).toEqual([2, 2, 2]);
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(false);
  }, 10_000);

  it("opens the next backoff window when a recovery probe hits a network error", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(jsonResponse(502, {}));
      if (calls === 2) return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    await expect(request("/initial", { retry: false })).rejects.toMatchObject({ status: 502 });
    const firstDelay = timers.nextDelay();
    expect(firstDelay).not.toBeNull();
    timers.advanceBy(firstDelay as number);
    await Bun.sleep(0);

    await expect(request("/probe", { retry: false })).rejects.toBeInstanceOf(TypeError);
    const secondDelay = timers.nextDelay();
    expect(secondDelay).not.toBeNull();
    expect(secondDelay as number).toBeGreaterThanOrEqual(720);
    expect(secondDelay as number).toBeLessThanOrEqual(1_080);

    const queued = request<{ ok: boolean }>("/queued", { retry: false });
    await Bun.sleep(0);
    expect(calls).toBe(2);
    timers.advanceBy(secondDelay as number);
    await expect(queued).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
  }, 10_000);

  it("releases a recovery probe immediately when it receives a non-5xx error", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(jsonResponse(502, {}));
      if (calls === 2) return Promise.resolve(jsonResponse(401, { message: "unauthorized" }));
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    await expect(request("/initial", { retry: false })).rejects.toMatchObject({ status: 502 });
    const firstDelay = timers.nextDelay();
    expect(firstDelay).not.toBeNull();
    timers.advanceBy(firstDelay as number);
    await Bun.sleep(0);

    await expect(request("/probe", { retry: false })).rejects.toMatchObject({ status: 401 });
    expect(timers.nextDelay()).toBeNull();

    const queued = request<{ ok: boolean }>("/queued", { retry: false });
    await expect(queued).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
  }, 10_000);

  it("lets a concurrent successful GET reset degradation after another GET reports 5xx", async () => {
    let resolveFailure: ((response: Response) => void) | undefined;
    let resolveSuccess: ((response: Response) => void) | undefined;
    const failureResponse = new Promise<Response>((resolve) => {
      resolveFailure = resolve;
    });
    const successResponse = new Promise<Response>((resolve) => {
      resolveSuccess = resolve;
    });
    globalThis.fetch = mock((url: string) =>
      url.endsWith("/failing") ? failureResponse : successResponse,
    ) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    const failing = request("/failing", { retry: false });
    const successful = request<{ ok: boolean }>("/successful", { retry: false });

    resolveFailure?.(jsonResponse(502, {}));
    await expect(failing).rejects.toMatchObject({ status: 502 });
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(true);

    resolveSuccess?.(jsonResponse(200, { ok: true }));
    await expect(successful).resolves.toEqual({ ok: true });
    expect(apiNetworkBackoff.getSnapshot()).toEqual({ degraded: false, failureRound: 0, retryDelayMs: null });
    expect(timers.nextDelay()).toBeNull();
  }, 10_000);

  it("keeps repeated polling calls for the same GET single-flight during recovery", async () => {
    let calls = 0;
    let releaseProbe: ((response: Response) => void) | undefined;
    const probeResponse = new Promise<Response>((resolve) => {
      releaseProbe = resolve;
    });
    globalThis.fetch = mock(() => {
      calls += 1;
      return calls === 1 ? Promise.resolve(jsonResponse(502, {})) : probeResponse;
    }) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    const firstPoll = request<{ ok: boolean }>("/same-poll");
    for (let index = 0; index < 40 && timers.nextDelay() === null; index += 1) await Bun.sleep(0);
    const repeatedPoll = request<{ ok: boolean }>("/same-poll");
    expect(repeatedPoll).toBe(firstPoll);
    expect(calls).toBe(1);

    const retryDelay = timers.nextDelay();
    expect(retryDelay).not.toBeNull();
    timers.advanceBy(retryDelay as number);
    await Bun.sleep(0);
    expect(calls).toBe(2);

    releaseProbe?.(jsonResponse(200, { ok: true }));
    await expect(Promise.all([firstPoll, repeatedPoll])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(calls).toBe(2);
  });

  it("does not reuse a pre-mutation GET for the mandatory refresh", async () => {
    let getCalls = 0;
    let releaseStaleGet: ((response: Response) => void) | undefined;
    const staleGet = new Promise<Response>((resolve) => {
      releaseStaleGet = resolve;
    });
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(jsonResponse(200, { saved: true }));
      getCalls += 1;
      return getCalls === 1 ? staleGet : Promise.resolve(jsonResponse(200, { version: "after-mutation" }));
    }) as unknown as typeof fetch;

    const beforeMutation = request<{ version: string }>("/resource");
    await expect(request("/resource", { method: "POST", body: { name: "new" } })).resolves.toEqual({
      saved: true,
    });
    const afterMutation = request<{ version: string }>("/resource");

    expect(afterMutation).not.toBe(beforeMutation);
    await expect(afterMutation).resolves.toEqual({ version: "after-mutation" });
    expect(getCalls).toBe(2);
    releaseStaleGet?.(jsonResponse(200, { version: "before-mutation" }));
    await expect(beforeMutation).resolves.toEqual({ version: "before-mutation" });
  });

  it("retries on network error (fetch rejects)", async () => {
    let calls = 0;
    const fn = mock(() => {
      calls++;
      if (calls === 1) return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    globalThis.fetch = fn;

    const timers = enableFakeTimers();
    const pending = request<{ ok: boolean }>("/net", { method: "POST", body: {} });
    await waitForTimer(timers, 300);
    timers.advanceBy(300);
    const result = await pending;

    expect(result).toEqual({ ok: true });
    expect(calls).toBe(2);
  }, 10_000);

  it("does NOT retry on 400", async () => {
    const h = captureFetch(() => jsonResponse(400, { message: "bad input" }));
    globalThis.fetch = h.fetchMock;

    await expect(request("/bad", { method: "POST", body: {} })).rejects.toBeInstanceOf(ApiError);
    expect(h.captures).toHaveLength(1);
  });

  it("does NOT retry on 401 / 403 / 404", async () => {
    for (const status of [401, 403, 404]) {
      const h = captureFetch(() => jsonResponse(status, { message: `err ${status}` }));
      globalThis.fetch = h.fetchMock;

      await expect(request("/auth", { method: "POST", body: {} })).rejects.toMatchObject({ status });
      expect(h.captures).toHaveLength(1);
    }
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(false);
  });

  it("does NOT retry a 504 the worker coded as an upstream timeout: its wait was already spent", async () => {
    // A Talent task's Files tab against a Marketplace that does not answer: the worker gives up
    // after its 15 s budget and answers this 504, and three more tries kept the panel loading a minute.
    for (const method of ["GET", "POST"]) {
      const h = captureFetch(
        () =>
          ({
            ok: false,
            status: 504,
            headers: new Headers({ "Content-Type": "application/json" }),
            json: () => Promise.resolve({ error: "ExternalServiceTimeoutError", code: "EXTERNAL_SERVICE_TIMEOUT" }),
          }) as unknown as Response,
      );
      globalThis.fetch = h.fetchMock;

      await expect(request(`/tasks/t-504-${method}/human-files`, { method })).rejects.toMatchObject({
        status: 504,
        body: { code: "EXTERNAL_SERVICE_TIMEOUT" },
      });
      expect(h.captures).toHaveLength(1);
    }
  });

  it("reads the same timeout code the worker sends", () => {
    // A rename on one side alone would quietly give a Marketplace 504 its four tries back.
    expect(EXTERNAL_SERVICE_TIMEOUT_CODE).toBe(WORKER_EXTERNAL_SERVICE_TIMEOUT_CODE);
  });

  it("still retries any other 504, from a gateway or from Studio itself", async () => {
    for (const response of [() => gatewayErrorResponse(504), () => appErrorResponse(504)]) {
      const h = captureFetch((attempt) => (attempt === 0 ? response() : jsonResponse(200, { ok: true })));
      globalThis.fetch = h.fetchMock;

      await expect(request("/compact", { method: "POST", body: {} })).resolves.toEqual({ ok: true });
      expect(h.captures).toHaveLength(2);
    }
  }, 10_000);

  it("exhausts retry budget on persistent 500 and throws ApiError", async () => {
    const h = captureFetch(() => jsonResponse(500, { message: "down" }));
    globalThis.fetch = h.fetchMock;

    const timers = enableFakeTimers();
    const pending = request("/dead", { method: "POST", body: {}, retry: 2 });
    await waitForTimer(timers, 300);
    timers.advanceBy(300);
    await waitForTimer(timers, 900);
    timers.advanceBy(900);
    await expect(pending).rejects.toMatchObject({ status: 500 });
    expect(h.captures).toHaveLength(3); // 1 initial + 2 retries
  }, 10_000);

  it("respects retry:false for a GET while retaining degraded state", async () => {
    const h = captureFetch(() => jsonResponse(500, {}));
    globalThis.fetch = h.fetchMock;

    await expect(request("/once", { retry: false })).rejects.toMatchObject({ status: 500 });
    expect(h.captures).toHaveLength(1);
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(true);
  });

  it("does not hold a mutation behind a degraded GET window", async () => {
    const calls: string[] = [];
    globalThis.fetch = mock((url: string) => {
      calls.push(url);
      if (url.endsWith("/poll")) return Promise.resolve(jsonResponse(502, {}));
      return Promise.resolve(jsonResponse(200, { saved: true }));
    }) as unknown as typeof fetch;

    await expect(request("/poll", { retry: false })).rejects.toMatchObject({ status: 502 });
    await expect(request("/save", { method: "POST", body: {} })).resolves.toEqual({ saved: true });
    expect(calls).toEqual(["/api/poll", "/api/save"]);
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(true);
  });

  it("does not delay other GETs when one route answers a JSON 503", async () => {
    const calls: string[] = [];
    globalThis.fetch = mock((url: string) => {
      calls.push(url);
      if (url.endsWith("/teams/me/plans")) return Promise.resolve(appErrorResponse(503));
      return Promise.resolve(jsonResponse(200, { session: "s-1" }));
    }) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    const plans = request("/teams/me/plans");
    plans.catch(() => undefined);
    for (let index = 0; index < 40 && timers.nextDelay() === null; index += 1) await Bun.sleep(0);
    expect(timers.nextDelay()).not.toBeNull();

    await expect(request("/agent/tasks/x/session")).resolves.toEqual({ session: "s-1" });
    expect(calls).toEqual(["/api/teams/me/plans", "/api/agent/tasks/x/session"]);
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(false);
  }, 10_000);

  it("backs off repeated JSON 5xx answers on that path only, with growing windows", async () => {
    let plansCalls = 0;
    globalThis.fetch = mock((url: string) => {
      if (!url.includes("/teams/me/plans")) return Promise.resolve(jsonResponse(200, { ok: true }));
      plansCalls += 1;
      return Promise.resolve(plansCalls < 3 ? appErrorResponse(503) : jsonResponse(200, { plans: [] }));
    }) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    const plans = request<{ plans: unknown[] }>("/teams/me/plans?team=t-1");
    for (let index = 0; index < 40 && timers.nextDelay() === null; index += 1) await Bun.sleep(0);
    const firstDelay = timers.nextDelay() as number;
    expect(firstDelay).toBeGreaterThanOrEqual(240);
    expect(firstDelay).toBeLessThanOrEqual(360);
    expect(plansCalls).toBe(1);

    await expect(request("/projects")).resolves.toEqual({ ok: true });
    timers.advanceBy(firstDelay);
    for (let index = 0; index < 40 && plansCalls < 2; index += 1) await Bun.sleep(0);
    for (let index = 0; index < 40 && timers.nextDelay() === null; index += 1) await Bun.sleep(0);
    const secondDelay = timers.nextDelay() as number;
    expect(secondDelay).toBeGreaterThanOrEqual(720);
    expect(secondDelay).toBeLessThanOrEqual(1_080);

    timers.advanceBy(secondDelay);
    await expect(plans).resolves.toEqual({ plans: [] });
    expect(plansCalls).toBe(3);
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(false);
  }, 10_000);

  it("starts a path from the first window again after it recovers", async () => {
    const answers = [appErrorResponse(503), jsonResponse(200, { ok: true }), appErrorResponse(503)];
    globalThis.fetch = mock(() =>
      Promise.resolve(answers.shift() ?? jsonResponse(200, { ok: true })),
    ) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    const first = request("/plans");
    for (let index = 0; index < 40 && timers.nextDelay() === null; index += 1) await Bun.sleep(0);
    timers.advanceBy(timers.nextDelay() as number);
    await expect(first).resolves.toEqual({ ok: true });
    expect(timers.nextDelay()).toBeNull();

    await expect(request("/plans", { retry: false })).rejects.toMatchObject({ status: 503 });
    const delay = timers.nextDelay() as number;
    expect(delay).toBeGreaterThanOrEqual(240);
    expect(delay).toBeLessThanOrEqual(360);
  }, 10_000);

  it("starts a path from the first window again after a 4xx answer", async () => {
    const answers = [appErrorResponse(503), jsonResponse(404, { message: "gone" }), appErrorResponse(503)];
    globalThis.fetch = mock(() =>
      Promise.resolve(answers.shift() ?? jsonResponse(200, { ok: true })),
    ) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    await expect(request("/plans", { retry: false })).rejects.toMatchObject({ status: 503 });
    timers.advanceBy(timers.nextDelay() as number);
    await expect(request("/plans", { retry: false })).rejects.toMatchObject({ status: 404 });
    expect(timers.nextDelay()).toBeNull();

    await expect(request("/plans", { retry: false })).rejects.toMatchObject({ status: 503 });
    const delay = timers.nextDelay() as number;
    expect(delay).toBeGreaterThanOrEqual(240);
    expect(delay).toBeLessThanOrEqual(360);
  }, 10_000);

  it("still opens the shared backoff for a non-JSON gateway 502", async () => {
    globalThis.fetch = mock(() => Promise.resolve(gatewayErrorResponse(502))) as unknown as typeof fetch;

    await expect(request("/plans", { retry: false })).rejects.toMatchObject({ status: 502 });
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(true);
  });

  it("lets a recovery probe answered with a JSON 5xx end the shared outage", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls += 1;
      return Promise.resolve(calls === 1 ? gatewayErrorResponse(502) : appErrorResponse(503));
    }) as unknown as typeof fetch;

    const timers = enableFakeTimers();
    await expect(request("/initial", { retry: false })).rejects.toMatchObject({ status: 502 });
    timers.advanceBy(timers.nextDelay() as number);
    await Bun.sleep(0);

    await expect(request("/plans", { retry: false })).rejects.toMatchObject({ status: 503 });
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(false);
  }, 10_000);

  it("times out via AbortController and retries (default retry)", async () => {
    let calls = 0;
    const fn = mock((_url: string, init?: RequestInit) => {
      calls++;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    globalThis.fetch = fn;

    const timers = enableFakeTimers();
    const pending = request<{ ok: boolean }>("/slow", { method: "POST", body: {}, timeout: 50 });
    await waitForTimer(timers, 50);
    timers.advanceBy(50);
    await waitForTimer(timers, 300);
    timers.advanceBy(300);
    const result = await pending;

    expect(result).toEqual({ ok: true });
    expect(calls).toBe(2);
  }, 10_000);

  it("propagates caller abort without retrying", async () => {
    let calls = 0;
    const ctrl = new AbortController();
    const fn = mock((_url: string, init?: RequestInit) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }) as unknown as typeof fetch;
    globalThis.fetch = fn;

    const pending = request("/cancel", { method: "POST", body: {}, signal: ctrl.signal });
    await Bun.sleep(0);
    ctrl.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  it("forwards the caller's own abort reason instead of a generic AbortError", async () => {
    // Real fetch() rejects an aborted request with `signal.reason` — this
    // mock mirrors that instead of synthesizing its own AbortError, so the
    // assertion actually exercises client.ts's forwarding, not the mock's.
    const ctrl = new AbortController();
    const fn = mock((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;
    globalThis.fetch = fn;

    const pending = request("/cancel-custom-reason", { method: "POST", body: {}, signal: ctrl.signal });
    await Bun.sleep(0);
    const customReason = new DOMException("Component unmounted", "AbortError");
    ctrl.abort(customReason);

    await expect(pending).rejects.toBe(customReason);
  });

  it("does not dispatch a request whose caller signal is already aborted", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls++;
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    const ctrl = new AbortController();
    ctrl.abort();

    await expect(
      request("/cancelled-before-dispatch", { method: "POST", body: {}, signal: ctrl.signal }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(calls).toBe(0);
  });
});
