import { describe, expect, test } from "bun:test";
import { matchRouteEntry, type RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

const handler = async () => new Response("ok");
const entries = buildServerRouteEntries(
  new Proxy(
    {
      wrappedFavoriteProject: handler,
      wrappedUnfavoriteProject: handler,
      wrappedImportProjectFavorites: handler,
    },
    { get: (target, key) => (key in target ? (target as Record<string, unknown>)[key as string] : undefined) },
  ) as never,
).filter(Boolean) as RouteEntry[];

describe("project favorite route wiring", () => {
  test("mounts authenticated import and explicit favorite mutations", () => {
    const favorites = entries.filter((entry) => entry.id.startsWith("project-favorites."));
    expect(favorites.map((entry) => [entry.id, entry.method, entry.access])).toEqual([
      ["project-favorites.import", "POST", "auth"],
      ["project-favorites.favorite", "POST", "auth"],
      ["project-favorites.unfavorite", "DELETE", "auth"],
    ]);
  });

  test("favorite routes match UUIDs and reject malformed ids before generic project routes", () => {
    const favorite = entries.find((entry) => entry.id === "project-favorites.favorite");
    expect(
      favorite &&
        matchRouteEntry(favorite, {
          method: "POST",
          pathname: "/projects/44444444-4444-4444-8444-444444444444/favorite",
        })?.params,
    ).toEqual({ projectId: "44444444-4444-4444-8444-444444444444" });
    expect(
      favorite &&
        matchRouteEntry(favorite, {
          method: "POST",
          pathname: "/projects/not-a-uuid/favorite",
        }),
    ).toBeNull();
  });
});
