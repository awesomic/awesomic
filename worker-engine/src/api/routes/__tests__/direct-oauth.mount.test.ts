/**
 * Mount test: the direct Google/LinkedIn/Facebook start and callback routes are in the server route
 * table built by `buildServerRouteEntries`, public, GET, each on its own exact path and dispatching
 * the direct handlers — and no other provider gets a path.
 */

import { describe, expect, test } from "bun:test";
import type { RouteEntry } from "@/api/route-registry.ts";
import { directLoginStartLocation } from "@/api/routes/direct-oauth.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { DIRECT_LOGIN_PROVIDERS } from "@/auth/oauth/direct-login-providers.ts";

describe("direct social login route wiring", () => {
  const startHandler = async () => new Response(null, { status: 302 });
  const callbackHandler = async () => new Response(null, { status: 302 });
  // buildServerRouteEntries references handlers by name; the Proxy supplies the ones under test.
  const scope = new Proxy(
    { wrappedDirectOAuthStart: startHandler, wrappedDirectOAuthCallback: callbackHandler },
    { get: (t, p) => (p in t ? (t as Record<string, unknown>)[p as string] : undefined) },
  );
  const entries = buildServerRouteEntries(scope as never).filter(Boolean) as RouteEntry[];

  test.each([...DIRECT_LOGIN_PROVIDERS])("%s: public GET start and callback, each registered once", (provider) => {
    for (const [kind, handler] of [
      ["start", startHandler],
      ["callback", callbackHandler],
    ] as const) {
      const matching = entries.filter((e) => e.path === `/auth/${provider}/${kind}`);
      expect(matching.map((e) => e.id)).toEqual([`auth.${provider}.${kind}`]);
      expect(matching[0]?.access).toBe("public");
      expect(matching[0]?.method).toBe("GET");
      expect(matching[0]?.handler).toBe(handler);
    }
  });

  test("only the closed provider list is routed to the direct handlers", () => {
    const direct = entries.filter((e) => e.handler === startHandler || e.handler === callbackHandler);
    expect(direct).toHaveLength(DIRECT_LOGIN_PROVIDERS.length * 2);
  });

  test("builds a direct start location only when the provider route is ready", () => {
    const saved = {
      appOrigin: process.env.PUBLIC_APP_URL,
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    };
    const redis = {} as never;

    try {
      delete process.env.PUBLIC_APP_URL;
      delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      expect(directLoginStartLocation("marketplace", redis, "/projects")).toBeNull();
      expect(directLoginStartLocation("google", redis, "/projects")).toBeNull();

      process.env.GOOGLE_OAUTH_CLIENT_ID = "google-client";
      process.env.GOOGLE_OAUTH_CLIENT_SECRET = "google-secret";
      expect(directLoginStartLocation("google", undefined, "/projects")).toBeNull();
      expect(directLoginStartLocation("google", redis, "/projects")).toBeNull();

      process.env.PUBLIC_APP_URL = "https://studio.test";
      expect(directLoginStartLocation("google", redis, "/projects?tab=mine")).toBe(
        "/api/auth/google/start?return_to=%2Fprojects%3Ftab%3Dmine",
      );
    } finally {
      if (saved.appOrigin === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = saved.appOrigin;
      if (saved.clientId === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      else process.env.GOOGLE_OAUTH_CLIENT_ID = saved.clientId;
      if (saved.clientSecret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      else process.env.GOOGLE_OAUTH_CLIENT_SECRET = saved.clientSecret;
    }
  });
});
