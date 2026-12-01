import { describe, expect, test } from "bun:test";
import { createPinnedPublicFetch } from "../pinned-public-fetch.ts";

const publicLookup = async (hostname: string) => [
  { address: hostname === "one.example" ? "93.184.216.34" : "93.184.216.35", family: 4 },
];

describe("createPinnedPublicFetch", () => {
  test("rejects any reserved DNS answer", async () => {
    const fetch = createPinnedPublicFetch({
      lookup: (async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]) as never,
      fetch: async () => new Response("ok"),
    });
    await expect(fetch("https://one.example/path")).rejects.toThrow("reserved address");
  });

  test("rejects redirects", async () => {
    const fetch = createPinnedPublicFetch({
      lookup: publicLookup as never,
      fetch: async () => new Response(null, { status: 302 }),
    });
    await expect(fetch("https://one.example/path")).rejects.toThrow("redirect response rejected");
  });

  test("caps response bodies at 256 KiB", async () => {
    const fetch = createPinnedPublicFetch({
      lookup: publicLookup as never,
      fetch: async () => new Response(new Uint8Array(256 * 1024 + 1)),
    });
    await expect(fetch("https://one.example/path")).rejects.toThrow("response body exceeds limit");
  });

  test("a caller that downloads files raises the body cap", async () => {
    const fetch = createPinnedPublicFetch({
      lookup: publicLookup as never,
      fetch: async () => new Response(new Uint8Array(256 * 1024 + 1)),
      maxBodyBytes: 1024 * 1024,
    });
    expect((await (await fetch("https://one.example/a.avif")).arrayBuffer()).byteLength).toBe(256 * 1024 + 1);
  });

  test("validates and pins different hosts per request", async () => {
    const seen: Array<{ url: string; host: string | null }> = [];
    const fetch = createPinnedPublicFetch({
      lookup: publicLookup as never,
      fetch: async (input, init) => {
        seen.push({ url: String(input), host: new Headers(init?.headers).get("host") });
        return new Response("ok");
      },
    });
    await fetch("https://one.example/a");
    await fetch("https://two.example/b");
    expect(seen).toEqual([
      { url: "https://93.184.216.34/a", host: "one.example" },
      { url: "https://93.184.216.35/b", host: "two.example" },
    ]);
  });
});
