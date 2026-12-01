import { describe, expect, test } from "bun:test";
import { matchRouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { SITE_ACCESS_HANDSHAKE_ROUTE_PATH } from "../site-platform-access.ts";

describe("site platform access route", () => {
  test("mounts the public GET handshake on its exact path", () => {
    const handler = async () => new Response("access");
    const entry = buildServerRouteEntries({ wrappedAccessPlatformSite: handler }).find(
      (candidate) => candidate && candidate.id === "sites.access",
    );
    if (!entry) throw new Error("site access handshake is not registered");

    expect(entry.access).toBe("public");
    expect(matchRouteEntry(entry, { method: "GET", pathname: SITE_ACCESS_HANDSHAKE_ROUTE_PATH })?.entry.handler).toBe(
      handler,
    );
    expect(matchRouteEntry(entry, { method: "POST", pathname: SITE_ACCESS_HANDSHAKE_ROUTE_PATH })).toBeNull();
    expect(matchRouteEntry(entry, { method: "GET", pathname: `${SITE_ACCESS_HANDSHAKE_ROUTE_PATH}/extra` })).toBeNull();
  });
});
