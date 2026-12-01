import { afterEach, describe, expect, mock, test } from "bun:test";
import { ApiError } from "../client";
import { deleteKeychainEntry, keychainWriteError, listKeychainEntries, putKeychainEntry } from "../keychain";

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ENTRY_ID = "55555555-5555-4555-8555-555555555555";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
  clear: () => undefined,
  key: () => null,
  length: 0,
} as Storage;

const WIRE_ENTRY = {
  id: ENTRY_ID,
  scope_type: "project",
  scope_id: PROJECT_ID,
  name: "STRIPE_KEY",
  masked_tail: "4f2a",
  description: null,
  sealed: true,
  sealed_host: "api.stripe.com",
  sealed_header: "authorization",
  updated_by: "66666666-6666-4666-8666-666666666666",
  updated_by_name: "Ann",
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-05T00:00:00.000Z",
};

interface Capture {
  url: string;
  method: string;
  body: unknown;
}

function mockFetch(json: unknown, status = 200): Capture[] {
  const captures: Capture[] = [];
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    return Promise.resolve(
      new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } }),
    );
  }) as unknown as typeof fetch;
  return captures;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("keychain API", () => {
  test("lists one scope by query and converts the metadata to camelCase", async () => {
    const captures = mockFetch({ entries: [WIRE_ENTRY] });
    const entries = await listKeychainEntries("project", PROJECT_ID);
    expect(captures[0]?.url).toContain(`/keychain?scope_type=project&scope_id=${PROJECT_ID}`);
    expect(entries[0]).toMatchObject({
      name: "STRIPE_KEY",
      scopeType: "project",
      maskedTail: "4f2a",
      sealedHost: "api.stripe.com",
      sealedHeader: "authorization",
      updatedByName: "Ann",
    });
  });

  test("puts a value with snake_case sealed fields on the scope + name path", async () => {
    const captures = mockFetch({ entry: WIRE_ENTRY });
    const saved = await putKeychainEntry("project", PROJECT_ID, "STRIPE_KEY", {
      value: "sk_test_fake_fake_fake_0000",
      sealed: true,
      sealedHost: "api.stripe.com",
      sealedHeader: "authorization",
    });
    expect(captures[0]?.method).toBe("PUT");
    expect(captures[0]?.url).toEndWith(`/keychain/project/${PROJECT_ID}/STRIPE_KEY`);
    expect(captures[0]?.body).toEqual({
      value: "sk_test_fake_fake_fake_0000",
      sealed: true,
      sealed_host: "api.stripe.com",
      sealed_header: "authorization",
    });
    expect(saved.id).toBe(ENTRY_ID);
  });

  test("deletes by id", async () => {
    const captures = mockFetch({ ok: true });
    await deleteKeychainEntry(ENTRY_ID);
    expect(captures[0]?.method).toBe("DELETE");
    expect(captures[0]?.url).toEndWith(`/keychain/${ENTRY_ID}`);
  });

  test("reads the engine-name rename suggestion from a 400 body", async () => {
    mockFetch({ code: "engine_reserved_name", suggested_name: "MY_OPENAI_API_KEY" }, 400);
    const error = await putKeychainEntry("team", PROJECT_ID, "OPENAI_API_KEY", { value: "x".repeat(20) }).catch(
      (caught: unknown) => caught,
    );
    expect(keychainWriteError(error)).toEqual({ code: "engine_reserved_name", suggestedName: "MY_OPENAI_API_KEY" });
  });

  test("maps unknown codes and refused scopes without trusting the body", () => {
    expect(keychainWriteError(new ApiError({ status: 400, body: { code: "something_new" } }))).toEqual({
      code: "unknown",
      suggestedName: null,
    });
    expect(keychainWriteError(new ApiError({ status: 404, body: null })).code).toBe("forbidden");
    expect(keychainWriteError(new Error("network")).code).toBe("unknown");
  });
});
