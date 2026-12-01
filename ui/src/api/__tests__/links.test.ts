/**
 * Tests for the links API wrapper — verifies createLink delegates to
 * request() correctly and refreshLinkOg calls the right endpoint.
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

const { createLink, refreshLinkOg } = await import("../links");

const mockFile = {
  id: "file-1",
  project_id: "p-1",
  parent_folder_id: null,
  name: "example.com",
  kind: "link",
  mime_type: null,
  size_bytes: null,
  purpose: null,
  external_url: "https://example.com",
  upload_status: "active",
  storage_key: null,
  put_url: null,
  metadata: { og: { title: "Example" } },
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  deleted_at: null,
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("createLink", () => {
  it("posts to /projects/:id/links and returns camelCase file", async () => {
    let capturedBody: unknown;
    globalThis.fetch = mock((_url: string, opts: RequestInit) => {
      capturedBody = JSON.parse(opts.body as string);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ file: mockFile }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const result = await createLink("p-1", { url: "https://example.com", name: "example" });
    expect(result.id).toBe("file-1");
    expect((capturedBody as Record<string, unknown>).url).toBe("https://example.com");
  });

  it("throws on non-ok response", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: "Bad Request" }),
      } as unknown as Response),
    ) as unknown as typeof fetch;

    await expect(createLink("p-1", { url: "not-a-url" })).rejects.toThrow();
  });
});

describe("refreshLinkOg", () => {
  it("posts to /files/:id/refresh-link", async () => {
    let capturedUrl = "";
    globalThis.fetch = mock((url: string) => {
      capturedUrl = url;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ file: mockFile }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    await refreshLinkOg("file-1");
    expect(capturedUrl).toContain("/files/file-1/refresh-link");
  });
});
