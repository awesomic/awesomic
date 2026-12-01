import { describe, expect, test } from "bun:test";
import { matchRouteEntry, type RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

const handler = async () => new Response("ok");
const entries = buildServerRouteEntries(
  new Proxy(
    {
      wrappedListSidebarNavigation: handler,
      wrappedListSidebarProjectChats: handler,
      wrappedSearchSidebarNavigation: handler,
    },
    { get: (target, key) => (key in target ? (target as Record<string, unknown>)[key as string] : undefined) },
  ) as never,
).filter(Boolean) as RouteEntry[];

describe("sidebar navigation route wiring", () => {
  test("mounts only authenticated GET routes", () => {
    expect(
      entries
        .filter((entry) => entry.id.startsWith("sidebar-navigation."))
        .map((entry) => [entry.id, entry.method, entry.access]),
    ).toEqual([
      ["sidebar-navigation.list", "GET", "auth"],
      ["sidebar-navigation.search", "GET", "auth"],
      ["sidebar-navigation.chats", "GET", "auth"],
    ]);
  });

  test("chat paging requires a UUID project id", () => {
    const chats = entries.find((entry) => entry.id === "sidebar-navigation.chats");
    expect(
      chats &&
        matchRouteEntry(chats, {
          method: "GET",
          pathname: "/sidebar-navigation/projects/33333333-3333-4333-8333-333333333333/chats",
        })?.params,
    ).toEqual({ projectId: "33333333-3333-4333-8333-333333333333" });
    expect(
      chats &&
        matchRouteEntry(chats, {
          method: "GET",
          pathname: "/sidebar-navigation/projects/nope/chats",
        }),
    ).toBeNull();
  });
});
