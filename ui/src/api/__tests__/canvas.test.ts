/**
 * Tests for the canvas API wrapper — Codex /review round-14 flagged it
 * as the only new `ui/src/api/*` module without a sibling wrapper test.
 * Covers the four exported calls (listCanvasItems, pinCanvasItem,
 * patchCanvasItem, unpinCanvasItem) on the HTTP boundary: URL, method,
 * body shape, and response round-trip through the schema guard.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const { listCanvasItems, pinCanvasItem, patchCanvasItem, unpinCanvasItem } = await import("../canvas");
const { ApiError } = await import("../client");

interface Captured {
  url: string;
  method: string | undefined;
  body: unknown;
}

function mockFetch(
  responseBody: unknown,
  status = 200,
): {
  capture: { value: Captured | null };
  fetchMock: typeof fetch;
} {
  const capture: { value: Captured | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    capture.value = {
      url,
      method: init?.method,
      body: init?.body ? JSON.parse(init.body as string) : null,
    };
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(responseBody),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { capture, fetchMock: fn };
}

const ITEM_ROW = {
  id: "00000000-0000-0000-0000-000000000001",
  project_id: "00000000-0000-0000-0000-000000000002",
  item_kind: "file",
  item_id: "00000000-0000-0000-0000-000000000003",
  x: 100,
  y: 200,
  w: 320,
  h: 240,
  z: 1,
  rotation: 0,
  locked: false,
  created_at: "2026-04-22T00:00:00Z",
  updated_at: "2026-04-22T00:00:00Z",
};

describe("canvas API wrapper", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("listCanvasItems — GETs /projects/:id/canvas/items + unwraps items[]", async () => {
    const h = mockFetch({ items: [ITEM_ROW] });
    globalThis.fetch = h.fetchMock;

    const items = await listCanvasItems("00000000-0000-0000-0000-000000000002");

    expect(h.capture.value?.url).toContain("/projects/00000000-0000-0000-0000-000000000002/canvas/items");
    expect(h.capture.value?.method).toBeUndefined(); // GET is the default
    expect(items).toHaveLength(1);
    // case conversion: snake response → camel on the wire
    expect(items[0]?.projectId).toBe("00000000-0000-0000-0000-000000000002");
    expect(items[0]?.itemKind).toBe("file");
  });

  it("pinCanvasItem — POSTs to /projects/:id/canvas/items with the input body", async () => {
    const h = mockFetch({ item: ITEM_ROW });
    globalThis.fetch = h.fetchMock;

    await pinCanvasItem("00000000-0000-0000-0000-000000000002", {
      itemKind: "file",
      itemId: "00000000-0000-0000-0000-000000000003",
      x: 100,
      y: 200,
    });

    expect(h.capture.value?.url).toContain("/projects/00000000-0000-0000-0000-000000000002/canvas/items");
    expect(h.capture.value?.method).toBe("POST");
    // Body passes through snake-case conversion at the boundary.
    expect(h.capture.value?.body).toMatchObject({
      item_kind: "file",
      item_id: "00000000-0000-0000-0000-000000000003",
      x: 100,
      y: 200,
    });
  });

  it("patchCanvasItem — PATCHes /canvas/items/:id and returns item", async () => {
    const h = mockFetch({ item: { ...ITEM_ROW, x: 500 } });
    globalThis.fetch = h.fetchMock;

    const item = await patchCanvasItem("00000000-0000-0000-0000-000000000001", { x: 500 });

    expect(h.capture.value?.url).toContain("/canvas/items/00000000-0000-0000-0000-000000000001");
    expect(h.capture.value?.method).toBe("PATCH");
    expect(item.x).toBe(500);
  });

  it("unpinCanvasItem — DELETEs /canvas/items/:id", async () => {
    const h = mockFetch(null, 204);
    globalThis.fetch = h.fetchMock;

    await unpinCanvasItem("00000000-0000-0000-0000-000000000001");

    expect(h.capture.value?.url).toContain("/canvas/items/00000000-0000-0000-0000-000000000001");
    expect(h.capture.value?.method).toBe("DELETE");
  });

  it("surfaces ApiError on HTTP failure", async () => {
    const h = mockFetch({ error: "forbidden" }, 403);
    globalThis.fetch = h.fetchMock;

    await expect(listCanvasItems("00000000-0000-0000-0000-000000000002")).rejects.toBeInstanceOf(ApiError);
  });
});
