import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { blockCreator, fetchBlockedCreators, unblockCreator } = await import(`../user-blocks.ts?fresh=${Date.now()}`);

const captured: Array<{ url: string; method: string; body: unknown }> = [];
let responseBody: unknown = { blocked: true };
const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  captured.push({
    url: String(input),
    method: init?.method ?? "GET",
    body: init?.body ? JSON.parse(String(init.body)) : null,
  });
  return new Response(JSON.stringify(responseBody), { headers: { "Content-Type": "application/json" } });
}) as unknown as typeof fetch;

afterEach(() => {
  captured.length = 0;
  responseBody = { blocked: true };
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("user blocks API", () => {
  test("blocks by naming the work, never the creator", async () => {
    await blockCreator({ type: "gallery_item", id: "g1" });
    expect(captured[0]).toMatchObject({ method: "POST", body: { target_type: "gallery_item", target_id: "g1" } });
    expect(captured[0]?.url).toEndWith("/user-blocks");
  });

  test("lists blocked creators in camelCase and unblocks by user id", async () => {
    responseBody = {
      blocks: [{ user_id: "u1", name: null, created_at: "2026-10-14T00:00:00.000Z" }],
    };
    expect(await fetchBlockedCreators()).toEqual([{ userId: "u1", name: null, createdAt: "2026-10-14T00:00:00.000Z" }]);
    responseBody = { blocked: false };
    await unblockCreator("u1");
    expect(captured[1]).toMatchObject({ method: "DELETE" });
    expect(captured[1]?.url).toEndWith("/user-blocks/u1");
  });
});
