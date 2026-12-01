import { describe, expect, test } from "bun:test";
import { matchRouteEntry, type RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

const handler = async () => new Response("ok");
const entries = buildServerRouteEntries(
  new Proxy(
    {
      wrappedUploadChunk: handler,
      wrappedUploadChunkComplete: handler,
      wrappedUploadChunkStatus: handler,
      wrappedUploadChunkCancel: handler,
    },
    {
      get: (target, key) => (key in target ? (target as Record<string, unknown>)[key as string] : undefined),
    },
  ) as never,
).filter(Boolean) as RouteEntry[];

describe("project-file upload route wiring", () => {
  test("does not mount the retired legacy upload routes", () => {
    expect(entries.some((entry) => entry.id === "files.stream-upload")).toBe(false);
    expect(entries.some((entry) => entry.id === "files.upload-complete")).toBe(false);
  });

  test("mounts the four authenticated protocol operations", () => {
    expect(
      entries
        .filter((entry) => entry.id.startsWith("files.upload-chunk"))
        .map((entry) => [entry.id, entry.method, entry.access]),
    ).toEqual([
      ["files.upload-chunk", "PUT", "auth"],
      ["files.upload-chunk-complete", "POST", "auth"],
      ["files.upload-chunk-status", "GET", "auth"],
      ["files.upload-chunk-cancel", "DELETE", "auth"],
    ]);
  });

  test("the byte route accepts only an exact UUID and numeric index", () => {
    const route = entries.find((entry) => entry.id === "files.upload-chunk");
    expect(route).toBeDefined();
    if (!route) throw new Error("files.upload-chunk route is not mounted");
    const valid = "/files/33333333-3333-4333-8333-333333333333/upload-chunks/12";
    expect(matchRouteEntry(route, { method: "PUT", pathname: valid })).not.toBeNull();
    expect(matchRouteEntry(route, { method: "PUT", pathname: `/prefix${valid}` })).toBeNull();
    expect(
      matchRouteEntry(route, {
        method: "PUT",
        pathname: valid.replace("/12", "/complete"),
      }),
    ).toBeNull();
  });
});
