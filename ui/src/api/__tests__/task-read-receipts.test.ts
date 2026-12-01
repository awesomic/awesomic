import { afterEach, describe, expect, test } from "bun:test";
import { markTaskReadReceipt } from "../task-read-receipts";

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
  else
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: originalLocalStorage,
    });
});

describe("task read receipt API", () => {
  test("posts only the snake-case activity acknowledgement", async () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
        clear: () => {},
        key: () => null,
        length: 0,
      },
    });
    const calls: Array<{ input: RequestInfo | URL; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    await markTaskReadReceipt("task / id", "2026-08-10T10:00:00.000Z");
    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.input)).toBe("/api/tasks/task%20%2F%20id/read");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ activity_at: "2026-08-10T10:00:00.000Z" });
  });
});
