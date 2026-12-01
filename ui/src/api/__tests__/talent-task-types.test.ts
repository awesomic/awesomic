import { afterEach, describe, expect, mock, test } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const { getTalentTaskTypes } = await import("../talent-task-types");
const originalFetch = globalThis.fetch;

function response(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("getTalentTaskTypes", () => {
  test("reads the catalog route once into camelCase", async () => {
    const fetchMock = mock(async () =>
      response({
        task_types: [{ id: "12866", slug: null, title: "Logo & Identity" }],
        can_submit: true,
        reason_code: null,
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(getTalentTaskTypes()).resolves.toEqual({
      // An older worker sends no `requires`: the type is orderable.
      taskTypes: [{ id: "12866", slug: null, title: "Logo & Identity", requires: null }],
      canSubmit: true,
      reasonCode: null,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/marketplace/human-task-types");
  });

  test("refuses a catalog that does not match the contract", async () => {
    globalThis.fetch = mock(async () =>
      response({ task_types: [{ id: 12866, title: "Logo" }], can_submit: true, reason_code: null }),
    ) as unknown as typeof fetch;

    await expect(getTalentTaskTypes()).rejects.toThrow();
  });
});
