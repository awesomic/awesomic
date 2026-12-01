/**
 * Mount test: proves the OG handler is actually wired into the server's route
 * table by `buildServerRouteEntries`, so the route is not dead-on-arrival.
 */

import { describe, expect, test } from "bun:test";
import type { RouteEntry } from "@/api/route-registry.ts";
import { createOgRouteHandler } from "@/api/routes/og.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

function findOgEntry() {
  const scope = new Proxy(
    {
      ogRouteHandler: createOgRouteHandler({
        getGalleryItem: async () => null,
        isPreviewPublic: async () => false,
      }),
    },
    { get: (t, p) => (p in t ? (t as Record<string, unknown>)[p as string] : undefined) },
  );
  const entries = buildServerRouteEntries(scope as never).filter(Boolean) as RouteEntry[];
  return entries.find((e) => e.id === "og");
}

describe("OG route wiring", () => {
  test("buildServerRouteEntries registers a public GET/HEAD og entry", () => {
    const og = findOgEntry();
    expect(og).toBeTruthy();
    expect(og?.access).toBe("public");
    expect(og?.method).toEqual(["GET", "HEAD"]);
  });

  test("the registered entry matches only /og paths", () => {
    const og = findOgEntry();
    const when = og?.when;
    expect(when?.({ method: "GET", pathname: "/og/tasks/x" })).toBe(true);
    expect(when?.({ method: "GET", pathname: "/og/showcase/x" })).toBe(true);
    expect(when?.({ method: "GET", pathname: "/tasks/x" })).toBe(false);
    expect(when?.({ method: "GET", pathname: "/artifacts/x.jpg" })).toBe(false);
  });

  test("the registered handler returns OG HTML", async () => {
    const og = findOgEntry();
    const res = await og?.handler(new Request("https://studio.example.test/og/tasks/x"), {
      params: {},
      pathname: "/og/tasks/x",
    });
    expect(res?.headers.get("content-type")).toContain("text/html");
    expect(await res?.text()).toContain('property="og:image"');
  });
});
