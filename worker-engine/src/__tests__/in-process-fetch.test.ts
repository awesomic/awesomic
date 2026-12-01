/**
 * Smoke tests for the `fetchInProcess` helper. Boots a tiny Bun.serve with
 * inline routes (no DB) so the helper can be exercised without a Postgres
 * fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerInstance } from "@/api/server.ts";
import { fetchInProcess } from "./in-process-fetch.ts";

describe("fetchInProcess — smoke", () => {
  let serverInstance: ServerInstance;

  beforeAll(() => {
    const server = Bun.serve({
      port: 0,
      idleTimeout: 255,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/json") {
          return Response.json({ hello: "world", method: req.method });
        }
        if (url.pathname === "/text") {
          return new Response("plain", { headers: { "content-type": "text/plain" } });
        }
        if (url.pathname === "/error") {
          return new Response("nope", { status: 418 });
        }
        if (url.pathname === "/echo-headers") {
          return Response.json({ auth: req.headers.get("authorization") ?? null });
        }
        return new Response("not found", { status: 404 });
      },
    });
    serverInstance = {
      server,
      closeCursorJwtIssuer: async () => 0,
      stop: () => server.stop(),
    };
  });

  afterAll(() => {
    serverInstance.stop();
  });

  test("auto-parses JSON responses", async () => {
    const res = await fetchInProcess<{ hello: string; method: string }>(serverInstance, "/json");
    expect(res.status).toBe(200);
    expect(res.body.hello).toBe("world");
    expect(res.body.method).toBe("GET");
  });

  test("propagates HTTP method via init", async () => {
    const res = await fetchInProcess<{ method: string }>(serverInstance, "/json", {
      method: "POST",
    });
    expect(res.body.method).toBe("POST");
  });

  test("returns text body for non-JSON content-type", async () => {
    const res = await fetchInProcess<string>(serverInstance, "/text");
    expect(res.status).toBe(200);
    expect(res.body).toBe("plain");
  });

  test("preserves non-2xx status codes", async () => {
    const res = await fetchInProcess<string>(serverInstance, "/error");
    expect(res.status).toBe(418);
    expect(res.body).toBe("nope");
  });

  test("forwards headers through init.headers", async () => {
    const res = await fetchInProcess<{ auth: string | null }>(serverInstance, "/echo-headers", {
      headers: { Authorization: "Bearer abc" },
    });
    expect(res.body.auth).toBe("Bearer abc");
  });

  test("404 responses still parse cleanly", async () => {
    const res = await fetchInProcess<string>(serverInstance, "/missing");
    expect(res.status).toBe(404);
    expect(res.body).toBe("not found");
  });
});
