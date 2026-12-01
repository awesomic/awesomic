import { describe, expect, test } from "bun:test";
import { matchRouteEntry, type RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

const reached: string[] = [];
const handlerFor = (name: string) => async () => {
  reached.push(name);
  return new Response(name);
};
const entries = buildServerRouteEntries(
  new Proxy(
    {
      wrappedMemoryList: handlerFor("list"),
      wrappedMemoryCreate: handlerFor("create"),
      wrappedMemoryTransfer: handlerFor("transfer"),
    },
    { get: (target, key) => (key in target ? (target as Record<string, unknown>)[key as string] : undefined) },
  ) as never,
).filter(Boolean) as RouteEntry[];

function resolve(method: string, pathname: string): RouteEntry | undefined {
  return entries.find((entry) => matchRouteEntry(entry, { method, pathname }));
}

describe("Memory route wiring", () => {
  test("POST /memory resolves to the authenticated memory.create route and reaches its handler", async () => {
    const entry = resolve("POST", "/memory");
    expect(entry && [entry.id, entry.method, entry.access]).toEqual(["memory.create", "POST", "auth"]);
    const response = await (entry?.handler as (req: Request) => Promise<Response>)(
      new Request("http://x/memory", { method: "POST" }),
    );
    expect(await response.text()).toBe("create");
  });

  test("adding by hand does not shadow listing or the transfer route", () => {
    expect(resolve("GET", "/memory")?.id).toBe("memory.list");
    expect(resolve("POST", "/memory/transfer")?.id).toBe("memory.transfer");
  });
});
