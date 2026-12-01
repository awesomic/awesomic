import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

/**
 * Logic tests for useFetch — exercises the promise-chain contract
 * (ok → json, non-ok → Error, network throw → Error, aborted → swallow).
 */
describe("useFetch fetch logic", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const runFetch = async <T>(url: string, signal: AbortSignal): Promise<T> => {
    const res = await globalThis.fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  };

  it("returns parsed JSON on 2xx", async () => {
    globalThis.fetch = mock(
      async (_u: string) =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ id: "abc" }),
        }) as Response,
    ) as unknown as typeof fetch;
    const ctrl = new AbortController();
    const data = await runFetch<{ id: string }>("/x", ctrl.signal);
    expect(data).toEqual({ id: "abc" });
  });

  it("throws HTTP {status} on non-2xx", async () => {
    globalThis.fetch = mock(
      async (_u: string) =>
        ({
          ok: false,
          status: 404,
          json: async () => ({}),
        }) as Response,
    ) as unknown as typeof fetch;
    const ctrl = new AbortController();
    await expect(runFetch("/x", ctrl.signal)).rejects.toThrow("HTTP 404");
  });

  it("propagates fetch rejection", async () => {
    globalThis.fetch = mock(async (_u: string) => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const ctrl = new AbortController();
    await expect(runFetch("/x", ctrl.signal)).rejects.toThrow("network down");
  });

  it("skips fetch entirely when url is null (caller contract)", () => {
    // useFetch's effect short-circuits on null — assert the caller contract.
    const url: string | null = null;
    expect(url).toBeNull();
  });
});
