import { expect, test } from "bun:test";
import { createFallbackTrendsLoader } from "../explore-fallback-trends.ts";

// Public-only (open-source edition): an empty Featured list stays empty, with no outbound request.
test("the Featured fallback returns no cards and never fetches", async () => {
  const realFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = (async () => {
    fetched = true;
    throw new Error("no fetch expected");
  }) as unknown as typeof fetch;
  try {
    const loader = createFallbackTrendsLoader({
      pool: { query: async () => ({ rows: [] }) } as never,
      publicAppUrl: "https://studio.example.test",
    });
    expect(await loader.load()).toEqual([]);
    expect(fetched).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
