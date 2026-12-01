/**
 * `serveAllowedInternal`: the egress guard answers a capture's own file reads
 * from the worker, and only those. A server failure or a write method aborts
 * the request instead of escaping the route handler.
 */

import { describe, expect, test } from "bun:test";
import type { BrowserContext } from "playwright-core";
import { guardContextEgress, type ServedInternalResponse } from "../egress-guard.ts";

const PREFIX = "http://127.0.0.1:3000/agent/sessions/11111111-1111-4111-8111-111111111111/files/";
const PAGE = { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<h1>page</h1>") };

function fakeContext() {
  let handler: ((route: unknown) => Promise<void>) | null = null;
  const context = {
    route: async (_pattern: string, routeHandler: (route: unknown) => Promise<void>) => {
      handler = routeHandler;
    },
    routeWebSocket: async () => {},
    addInitScript: async () => {},
    on: () => {},
  } as unknown as BrowserContext;
  return {
    context,
    async route(url: string, method = "GET", resourceType = "stylesheet") {
      const outcome = { aborted: null as string | null, continued: false, fulfilled: null as unknown };
      await handler?.({
        request: () => ({
          url: () => url,
          method: () => method,
          resourceType: () => resourceType,
          isNavigationRequest: () => false,
          frame: () => ({ parentFrame: () => ({}) }),
        }),
        abort: async (reason: string) => {
          outcome.aborted = reason;
        },
        continue: async () => {
          outcome.continued = true;
        },
        fulfill: async (response: unknown) => {
          outcome.fulfilled = response;
        },
      });
      return outcome;
    },
  };
}

describe("guardContextEgress serveAllowedInternal", () => {
  test("a GET inside the prefix is answered by the worker; one outside never reaches it", async () => {
    const served: string[] = [];
    const fake = fakeContext();
    await guardContextEgress(
      fake.context,
      {
        allowedInternalPrefixes: [PREFIX],
        serveAllowedInternal: async (url): Promise<ServedInternalResponse> => {
          served.push(url);
          return PAGE;
        },
      },
      { resolveHost: async () => ["93.184.216.34"] },
    );

    expect((await fake.route(`${PREFIX}index.html`)).fulfilled).toEqual(PAGE);
    expect((await fake.route("http://127.0.0.1:3000/internal/runtime/runner/heartbeat")).aborted).toBe(
      "blockedbyclient",
    );
    expect((await fake.route("http://169.254.169.254/latest/meta-data/")).aborted).toBe("blockedbyclient");
    expect((await fake.route("https://cdn.example.com/app.css")).continued).toBe(true);
    expect(served).toEqual([`${PREFIX}index.html`]);
  });

  test("an untyped in-prefix read is served by the worker too", async () => {
    const fake = fakeContext();
    await guardContextEgress(fake.context, {
      allowedInternalPrefixes: [PREFIX],
      serveAllowedInternal: async () => PAGE,
    });

    expect((await fake.route(`${PREFIX}data.bin`, "GET", "other")).fulfilled).toEqual(PAGE);
  });

  test("a write method or a failing read aborts instead of throwing out of the route handler", async () => {
    const fake = fakeContext();
    await guardContextEgress(fake.context, {
      allowedInternalPrefixes: [PREFIX],
      serveAllowedInternal: async () => {
        throw new Error("worker unavailable");
      },
    });

    expect((await fake.route(`${PREFIX}form`, "POST")).aborted).toBe("failed");
    expect((await fake.route(`${PREFIX}index.html`)).aborted).toBe("failed");
  });
});
