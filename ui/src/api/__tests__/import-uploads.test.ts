/**
 * Tests for the import-uploads API wrapper.
 *
 * Three concerns the wrapper owns end-to-end (per Codex review #351):
 *   1. URL encoding of the relative path — each segment goes through
 *      `encodeURIComponent` while `/` separators stay as path separators
 *      so the server's `extractRelPath` decodes back to the original.
 *   2. Error handling — non-2xx responses bubble through `ApiError` with
 *      the structured backend error body intact (the backend now returns
 *      `not_in_manifest` / `import_total_exceeded` codes the chip UI
 *      surfaces).
 *   3. Response shape — `bytes` falls back to `blob.size` when the
 *      server doesn't echo it (idempotent replay path).
 *
 * The shared `request()` transport is exercised in `client.test.ts`;
 * this file targets only the wrapper's path/body/error glue.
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

// `mock.module` is process-global in bun (no scoped mock). The
// `imports-store.test.ts` file at `src/stores/__tests__/` registers a
// stub for `../../api/import-uploads` that resolves to the same module
// key as our `../import-uploads` here. If that test file runs first,
// our `await import("../import-uploads")` would yield the stub and our
// assertions about `encodeImportPath` / `uploadImportFile` would fail
// with the stub's identity-encode / no-op fetch.
//
// Bypass the mock + module cache via a cache-busting query string so we
// always pull the real implementation off disk regardless of suite order.
const realModuleUrl = `../import-uploads.ts?fresh=${Date.now()}-${Math.random()}`;
const { ApiError } = await import("../client");
const { encodeImportPath, uploadImportFile } = await import(realModuleUrl);

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function mockFetch(response: { ok: boolean; status?: number; json: unknown }): {
  captures: Captured[];
  fetchMock: typeof fetch;
} {
  const captures: Captured[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return Promise.resolve({
      ok: response.ok,
      status: response.status ?? (response.ok ? 200 : 500),
      json: () => Promise.resolve(response.json),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

describe("encodeImportPath", () => {
  it("preserves slash separators between segments", () => {
    expect(encodeImportPath("src/App.tsx")).toBe("src/App.tsx");
  });

  it("URL-encodes special characters within each segment", () => {
    expect(encodeImportPath('say "hello".ts')).toBe("say%20%22hello%22.ts");
    expect(encodeImportPath("dir with spaces/file.ts")).toBe("dir%20with%20spaces/file.ts");
  });

  it("keeps unicode safe via percent-encoding (no traversal vector)", () => {
    expect(encodeImportPath("café/menü.txt")).toBe("caf%C3%A9/men%C3%BC.txt");
  });

  it("does NOT collapse leading dots so `..` would round-trip — server traversal guard is the actual defence", () => {
    // The server's `resolveImportFilePath` is the authoritative
    // traversal guard. The wrapper does NOT scrub `..` segments — it
    // just round-trips bytes. Lock that contract so a future "helpful"
    // refactor doesn't introduce an untested encoding silently.
    expect(encodeImportPath("../etc/passwd")).toBe("..%2Fetc%2Fpasswd".replace(/%2F/g, "/"));
    // Above: each segment percent-encodes (..→.., etc/→etc, passwd→passwd).
    // The split keeps slashes literal, so the encoded form has unencoded "/".
    expect(encodeImportPath("../etc/passwd")).toBe("../etc/passwd");
  });
});

describe("uploadImportFile", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("PUTs to /uploads/imports/{id}/{encodedPath} with the blob body", async () => {
    const h = mockFetch({ ok: true, json: { ok: true, bytes: 42 } });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob(["x".repeat(42)], { type: "text/plain" });
    const result = await uploadImportFile("import-1", "src/App.tsx", blob);

    expect(h.captures).toHaveLength(1);
    expect(h.captures[0].url).toMatch(/\/uploads\/imports\/import-1\/src\/App\.tsx$/);
    expect(h.captures[0].method).toBe("PUT");
    // Content-Length is a forbidden header for browser fetch — the
    // browser computes it from the body. We must not set it manually
    // (Codex review #6, 2026-05-06).
    expect(h.captures[0].headers["Content-Length"]).toBeUndefined();
    // Bun's Blob normalises plain MIME types with `;charset=utf-8`.
    expect(h.captures[0].headers["Content-Type"]).toMatch(/^text\/plain/);
    expect(result.bytes).toBe(42);
  });

  it("encodes special characters in the URL path segment", async () => {
    const h = mockFetch({ ok: true, json: { ok: true, bytes: 10 } });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob(["x".repeat(10)]);
    await uploadImportFile("import-1", 'say "hello".ts', blob);

    expect(h.captures[0].url).toMatch(/\/uploads\/imports\/import-1\/say%20%22hello%22\.ts$/);
  });

  it("falls back to blob.size when the server response omits `bytes`", async () => {
    // Idempotent replay path: server may return `{ ok: true }` without
    // echoing bytes. Caller still wants the count for progress UI.
    const h = mockFetch({ ok: true, json: { ok: true } });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob(["x".repeat(123)]);
    const result = await uploadImportFile("import-1", "src/A.ts", blob);
    expect(result.bytes).toBe(123);
  });

  it("throws ApiError with the structured error body on non-2xx", async () => {
    // Codex review #351 introduces `not_in_manifest` and
    // `import_total_exceeded` server-side. The chip UI uses ApiError.body
    // to render the failure tooltip — must round-trip cleanly.
    const h = mockFetch({
      ok: false,
      status: 422,
      json: { error: "not_in_manifest", reason: "path 'x' is not in the manifest" },
    });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob(["x"]);
    let caught: unknown = null;
    try {
      await uploadImportFile("import-1", "x", blob);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as InstanceType<typeof ApiError>).status).toBe(422);
    expect((caught as InstanceType<typeof ApiError>).body).toEqual({
      error: "not_in_manifest",
      reason: "path 'x' is not in the manifest",
    });
  });

  it("throws ApiError on 413 (per-file or total cap exceeded)", async () => {
    const h = mockFetch({
      ok: false,
      status: 413,
      json: { error: "import_total_exceeded", max_bytes: 2_201_600, already_on_disk: 2_097_152 },
    });
    globalThis.fetch = h.fetchMock;

    const blob = new Blob(["x"]);
    let caught: unknown = null;
    try {
      await uploadImportFile("import-1", "second.bin", blob);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as InstanceType<typeof ApiError>).status).toBe(413);
    expect((caught as InstanceType<typeof ApiError>).body).toMatchObject({
      error: "import_total_exceeded",
    });
  });

  it("forwards AbortSignal to fetch (caller can cancel mid-upload)", async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetchMock = mock((_url: string, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, bytes: 1 }),
      } as unknown as Response);
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    const ac = new AbortController();
    await uploadImportFile("import-1", "x.txt", new Blob(["x"]), { signal: ac.signal });
    expect(receivedSignal).toBe(ac.signal);
  });
});
