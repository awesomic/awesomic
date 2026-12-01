/**
 * Tests for the files API wrapper — specifically `listAllFiles` follows
 * `nextCursor` through the full paginated response. Codex /review
 * round-11 (2026-04-22) flagged that ProjectCanvas/ProjectPage only
 * loaded the first 200-row page; the helper added in the same round
 * drives the canvas + drawer loop.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import { FILE_LIST_MAX_LIMIT } from "../../../../worker-engine/src/shared/file-list-limits.ts";
import { executeProjectListDeletePlan } from "../../components/project/project-list-delete-plan";
import { loadProjectFilesProgressively } from "../../hooks/project-files-progressive-loader";
import { installFakeTimers } from "../../test-utils/fake-timers";

let storedToken: string | null = null;

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => storedToken,
  setItem: (_key, value) => {
    storedToken = String(value);
  },
  removeItem: () => {
    storedToken = null;
  },
  clear: () => {
    storedToken = null;
  },
  key: () => null,
  length: 0,
} as Storage;

const {
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
  FILES_LIST_PAGE_SIZE,
  PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
  deleteFile,
  fetchFileTextPreview,
  getFile,
  listAllFiles,
  restoreFile,
  uploadInit,
} = await import("../files");

describe("file deletion rate limits", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("deletes 61 selected files across the server's 60-request window", async () => {
    const timers = installFakeTimers();
    let calls = 0;
    globalThis.fetch = mock(async () =>
      ++calls === 61
        ? Response.json({ message: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": "60" } })
        : Response.json({ deleted_at: "2026-10-01T00:00:00Z" }),
    ) as typeof fetch;
    try {
      const fileIds = Array.from({ length: 61 }, (_, index) => `file-${index}`);
      const deletion = executeProjectListDeletePlan(
        { folderIds: [], fileIds, selectedCount: 61, deleteCount: 61 },
        async (id) => {
          await deleteFile(id);
          return true;
        },
        () => undefined,
      );
      for (let step = 0; step < 5000 && timers.nextDelay() !== 60_000; step++) await Promise.resolve();
      expect(calls).toBe(61);
      expect(timers.nextDelay()).toBe(60_000);
      timers.advanceBy(59_999);
      await Promise.resolve();
      expect(calls).toBe(61);
      timers.advanceBy(1);
      expect((await deletion).size).toBe(61);
      expect(calls).toBe(62);
    } finally {
      timers.restore();
    }
  });

  it("waits for a rate-limited deletion and returns its recovery receipt", async () => {
    let calls = 0;
    globalThis.fetch = mock(async () =>
      ++calls === 1
        ? Response.json({ message: "Too many requests" }, { status: 429, headers: { "Retry-After": "0" } })
        : Response.json({ deleted_at: "2026-10-01T00:00:00Z" }),
    ) as typeof fetch;
    expect(await deleteFile("cleanup-file")).toEqual({ deletedAt: "2026-10-01T00:00:00Z" });
    expect(calls).toBe(2);
  });

  it("waits for a nonzero Retry-After on a rate-limited restore and returns the restored file", async () => {
    const timers = installFakeTimers();
    let calls = 0;
    globalThis.fetch = mock(async () =>
      ++calls === 1
        ? Response.json({ message: "Too many requests" }, { status: 429, headers: { "Retry-After": "15" } })
        : Response.json({
            file: {
              id: "cleanup-file",
              project_id: "project-1",
              parent_folder_id: null,
              kind: "file",
              name: "brief.pdf",
              mime_type: "application/pdf",
              size_bytes: "4",
              storage_path: "teams/t/projects/p/files/cleanup-file/v1",
              external_url: null,
              purpose: null,
              labels: [],
              metadata: {},
              upload_status: "active",
              current_version_id: "version-1",
              source_run_id: null,
              uploaded_by: "user-1",
              uploaded_by_name: "Alex",
              uploaded_by_email: "alex@example.com",
              created_at: "2026-05-18T00:00:00Z",
              updated_at: "2026-05-18T00:00:00Z",
              deleted_at: null,
            },
          }),
    ) as typeof fetch;
    try {
      const restoration = restoreFile("cleanup-file", "2026-10-01T00:00:00Z");
      for (let step = 0; step < 100 && timers.nextDelay() !== 15_000; step++) await Bun.sleep(0);
      expect(calls).toBe(1);
      expect(timers.nextDelay()).toBe(15_000);
      timers.advanceBy(14_999);
      await Bun.sleep(0);
      expect(calls).toBe(1);
      timers.advanceBy(1);
      expect((await restoration).id).toBe("cleanup-file");
      expect(calls).toBe(2);
    } finally {
      timers.restore();
    }
  });

  it("surfaces a persistent rate limit after bounded retries", async () => {
    const fetchMock = mock(async () =>
      Response.json(
        { message: "Still limited" },
        {
          status: 429,
          headers: { "Retry-After": "0" },
        },
      ),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    await expect(deleteFile("cleanup-file")).rejects.toThrow("Still limited");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not guess a delay for an invalid or excessive Retry-After", async () => {
    for (const value of ["invalid", "-1", "120", ""]) {
      const fetchMock = mock(async () =>
        Response.json(
          { message: "Limited" },
          {
            status: 429,
            headers: { "Retry-After": value },
          },
        ),
      );
      globalThis.fetch = fetchMock as typeof fetch;
      await expect(deleteFile("cleanup-file")).rejects.toThrow("Limited");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
});

describe("chat attachment upload contract", () => {
  it("uses the named attachment-only purpose", () => {
    expect(CHAT_ATTACHMENT_UPLOAD_PURPOSE).toBe("chat_attachment");
  });

  it("serializes the attachment purpose across the API case boundary", async () => {
    const originalFetch = globalThis.fetch;
    let body: string | undefined;
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      body = init?.body as string | undefined;
      return Promise.resolve(
        Response.json({
          upload: { chunk_bytes: 4_194_304, next_index: 0, next_offset: 0, state: "uploading" },
          file_id: "file-1",
        }),
      );
    }) as unknown as typeof fetch;
    try {
      await uploadInit({
        projectId: "project-1",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 4,
        purpose: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
        idempotencyKey: "00000000-0000-4000-8000-000000000001",
      });
      expect(JSON.parse(body ?? "{}")).toMatchObject({ purpose: "chat_attachment", project_id: "project-1" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

interface Captured {
  url: string;
  method?: string | undefined;
  body?: BodyInit | null | undefined;
}

function mockSequence(pages: Array<{ files: unknown[]; nextCursor: string | null }>): {
  captures: Captured[];
  fetchMock: typeof fetch;
} {
  const captures: Captured[] = [];
  let call = 0;
  const fn = mock((url: string) => {
    captures.push({ url });
    const page = pages[call] ?? { files: [], nextCursor: null };
    call += 1;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(page),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("listAllFiles — pagination follow-through", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    storedToken = null;
  });

  it("returns and publishes the single page when nextCursor is null", async () => {
    const h = mockSequence([{ files: [{ id: "a" }, { id: "b" }], nextCursor: null }]);
    globalThis.fetch = h.fetchMock;
    const snapshots: Array<readonly unknown[]> = [];
    const files = await listAllFiles({ projectId: "p-1" }, 50, (snapshot) => snapshots.push(snapshot));
    expect(files).toHaveLength(2);
    expect(snapshots.map((snapshot) => snapshot.map((file) => (file as { id: string }).id))).toEqual([["a", "b"]]);
    expect(h.captures).toHaveLength(1);
  });

  it("publishes the terminal empty page", async () => {
    const h = mockSequence([{ files: [], nextCursor: null }]);
    globalThis.fetch = h.fetchMock;
    const snapshots: Array<readonly unknown[]> = [];

    await expect(listAllFiles({ projectId: "p-1" }, 50, (snapshot) => snapshots.push(snapshot))).resolves.toEqual([]);
    expect(snapshots).toEqual([[]]);
  });

  it("publishes cumulative immutable snapshots while later pages are still loading", async () => {
    const secondPage = deferred<Response>();
    const firstSnapshotPublished = deferred<void>();
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(Response.json({ files: [{ id: "a" }], next_cursor: "cur-1" }));
      }
      return secondPage.promise;
    }) as unknown as typeof fetch;
    const snapshots: Array<readonly unknown[]> = [];
    let settled = false;

    const resultPromise = listAllFiles({ projectId: "p-1" }, 50, (snapshot) => {
      snapshots.push(snapshot);
      if (snapshots.length === 1) firstSnapshotPublished.resolve();
    }).then((files) => {
      settled = true;
      return files;
    });

    await firstSnapshotPublished.promise;
    expect(settled).toBe(false);
    expect(snapshots[0]?.map((file) => (file as { id: string }).id)).toEqual(["a"]);

    secondPage.resolve(Response.json({ files: [{ id: "b" }], next_cursor: null }));
    await expect(resultPromise).resolves.toHaveLength(2);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).not.toBe(snapshots[1]);
    expect(snapshots[0]?.map((file) => (file as { id: string }).id)).toEqual(["a"]);
    expect(snapshots[1]?.map((file) => (file as { id: string }).id)).toEqual(["a", "b"]);
  });

  it("follows nextCursor across pages and flattens the result", async () => {
    const h = mockSequence([
      { files: [{ id: "a" }, { id: "b" }], nextCursor: "cur-1" },
      { files: [{ id: "c" }], nextCursor: "cur-2" },
      { files: [{ id: "d" }, { id: "e" }], nextCursor: null },
    ]);
    globalThis.fetch = h.fetchMock;
    const files = await listAllFiles({ projectId: "p-1" });
    expect(files.map((f) => (f as { id: string }).id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(h.captures[0]?.url).not.toContain("cursor=");
    expect(h.captures[1]?.url).toContain("cursor=cur-1");
    expect(h.captures[2]?.url).toContain("cursor=cur-2");
  });

  it("fails closed at maxPages instead of returning a truncated catalog", async () => {
    const h = mockSequence([
      { files: [{ id: "a" }], nextCursor: "c1" },
      { files: [{ id: "b" }], nextCursor: "c2" },
      { files: [{ id: "c" }], nextCursor: "c3" },
      { files: [{ id: "d" }], nextCursor: "c4" }, // would keep going
    ]);
    globalThis.fetch = h.fetchMock;
    await expect(listAllFiles({ projectId: "p-1" }, 2)).rejects.toThrow("files_pagination_limit_exceeded");
    expect(h.captures).toHaveLength(3);
  });

  /** A server that pages `total` files at whatever `limit` the request asks for. */
  function mockCatalog(total: number) {
    const urls: string[] = [];
    let served = 0;
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      const limit = Number(new URL(url, "http://local").searchParams.get("limit") ?? 200);
      const count = Math.min(limit, total - served);
      const files = Array.from({ length: count }, (_, index) => ({ id: `file-${served + index}` }));
      served += count;
      return Promise.resolve(
        // The API returns a cursor for every full page, including the last one.
        Response.json({ files, next_cursor: count === limit ? `cursor-${urls.length}` : null }),
      );
    }) as unknown as typeof fetch;
    return urls;
  }

  it.each([10_013, 100_000, 250_000])("loads the complete %i-file catalog through the Files loader", async (total) => {
    const urls = mockCatalog(total);
    const published: number[] = [];

    const files = await loadProjectFilesProgressively({
      projectId: "p-1",
      revealFirstPage: true,
      loadAllFiles: listAllFiles,
      isCurrent: () => true,
      publishFirstPage: (page) => published.push(page.length),
    });

    expect(published).toEqual([200]);
    expect(files).toHaveLength(total);
    expect(new Set(files?.map((file) => file.id)).size).toBe(total);
    expect(files?.at(-1)?.id).toBe(`file-${total - 1}`);
    // One default-size first page, then 1,000-row pages and the confirming page.
    expect(urls).toHaveLength(Math.floor((total - 200) / 1000) + 2);
    expect(urls[0]).not.toContain("limit=");
    expect(urls.slice(1).every((url) => url.includes("limit=1000"))).toBe(true);
  });

  it("asks for no more rows than the server's maximum page", () => {
    expect(FILES_LIST_PAGE_SIZE).toBe(FILE_LIST_MAX_LIMIT);
  });

  it("rejects a catalog above 500,000 files even when the extra page is terminal", async () => {
    const urls = mockCatalog(500_001);

    await expect(listAllFiles({ projectId: "p-1" })).rejects.toThrow("files_pagination_limit_exceeded");
    expect(urls).toHaveLength(501);
  });

  it("fails at once when the server hands back the cursor it was given", async () => {
    const h = mockSequence([
      { files: [{ id: "a" }], nextCursor: "stuck" },
      { files: [{ id: "a" }], nextCursor: "stuck" },
      { files: [{ id: "a" }], nextCursor: "stuck" },
    ]);
    globalThis.fetch = h.fetchMock;

    await expect(listAllFiles({ projectId: "p-1" })).rejects.toThrow("files_pagination_cursor_repeated");
    expect(h.captures).toHaveLength(2);
  });

  it("stops before requesting the next cursor when pagination is aborted", async () => {
    const h = mockSequence([
      { files: [{ id: "a" }], nextCursor: "c1" },
      { files: [{ id: "b" }], nextCursor: null },
    ]);
    globalThis.fetch = h.fetchMock;
    const controller = new AbortController();

    const loading = listAllFiles({ projectId: "p-1" }, 50, () => controller.abort(new Error("project changed")), {
      signal: controller.signal,
    });

    await expect(loading).rejects.toThrow("project changed");
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.url).not.toContain("cursor=");
  });
});

describe("restoreFile", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    storedToken = null;
  });

  it("POSTs to the restore endpoint and returns the restored file", async () => {
    const captures: Captured[] = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captures.push({ url, method: init?.method, body: init?.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            file: {
              id: "file-1",
              project_id: "project-1",
              parent_folder_id: null,
              kind: "file",
              name: "brief.pdf",
              mime_type: "application/pdf",
              size_bytes: "4",
              storage_path: "teams/t/projects/p/files/file-1/v1",
              external_url: null,
              purpose: null,
              labels: [],
              metadata: {},
              upload_status: "active",
              current_version_id: "version-1",
              source_run_id: null,
              uploaded_by: "user-1",
              uploaded_by_name: "Alex",
              uploaded_by_email: "alex@example.com",
              created_at: "2026-05-18T00:00:00Z",
              updated_at: "2026-05-18T00:00:00Z",
              deleted_at: null,
            },
          }),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const restored = await restoreFile("file-1", "2026-08-01T12:00:00.000Z");

    expect(captures).toEqual([
      {
        url: "/api/files/file-1/restore",
        method: "POST",
        body: JSON.stringify({ expected_deleted_at: "2026-08-01T12:00:00.000Z" }),
      },
    ]);
    expect(restored.id).toBe("file-1");
    expect(restored.deletedAt).toBe(null);
  });

  it("requests and returns the authoritative recoverable-delete receipt", async () => {
    const captures: Captured[] = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captures.push({ url, method: init?.method, body: init?.body });
      return Promise.resolve(Response.json({ deleted_at: "2026-08-01T12:00:00.000Z" }));
    }) as unknown as typeof fetch;

    const receipt = await deleteFile("file-1");

    expect(captures).toEqual([{ url: "/api/files/file-1?recoverable_receipt=1", method: "DELETE", body: undefined }]);
    expect(receipt).toEqual({ deletedAt: "2026-08-01T12:00:00.000Z" });
  });
});

describe("getFile", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    storedToken = null;
  });

  it("uses the authenticated JSON API boundary and returns camelCase metadata", async () => {
    storedToken = "metadata-token";
    let captured: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captured = { url, init };
      return Promise.resolve(
        Response.json({
          file: {
            id: "file-1",
            project_id: "project-1",
            parent_folder_id: null,
            kind: "file",
            name: "notes.txt",
            mime_type: "text/plain",
            size_bytes: "12",
            storage_path: "file-1/v1",
            external_url: null,
            purpose: null,
            labels: [],
            metadata: {},
            upload_status: "active",
            current_version_id: "version-1",
            source_run_id: null,
            uploaded_by: "user-1",
            uploaded_by_name: "Alex",
            uploaded_by_email: "alex@example.com",
            created_at: "2026-07-26T00:00:00Z",
            updated_at: "2026-07-26T00:00:00Z",
            deleted_at: null,
          },
        }),
      );
    }) as unknown as typeof fetch;

    const file = await getFile("file-1");

    expect(captured?.url).toBe("/api/files/file-1");
    expect(new Headers(captured?.init?.headers).get("Authorization")).toBe("Bearer metadata-token");
    expect(file.projectId).toBe("project-1");
    expect(file.sizeBytes).toBe("12");
  });

  it("forwards caller abort to the authenticated metadata request without retry", async () => {
    let calls = 0;
    let requestSignal: AbortSignal | undefined;
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      calls += 1;
      requestSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("metadata aborted")), { once: true });
      });
    }) as unknown as typeof fetch;
    const controller = new AbortController();

    const pending = getFile("file-slow", { signal: controller.signal });
    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toThrow("metadata aborted");
    expect(requestSignal?.aborted).toBe(true);
    expect(calls).toBe(1);
  });
});

describe("fetchFileTextPreview", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    storedToken = null;
  });

  it("exports the shared 1 MiB preview limit", () => {
    expect(PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES).toBe(1_048_576);
  });

  it("returns empty without a stream request for an authoritative zero-byte file", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls += 1;
      return Promise.resolve(new Response("unexpected"));
    }) as unknown as typeof fetch;

    await expect(fetchFileTextPreview("empty", { sizeBytes: 0, maxBytes: 4 })).resolves.toEqual({
      text: "",
      truncated: false,
    });
    expect(calls).toBe(0);
  });

  it("fails closed before fetch for missing, invalid, or unsafe sizes and limits", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls += 1;
      return Promise.resolve(new Response("unexpected"));
    }) as unknown as typeof fetch;

    for (const sizeBytes of [null, undefined, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "oops"]) {
      await expect(fetchFileTextPreview("bad", { sizeBytes: sizeBytes as never, maxBytes: 4 })).rejects.toThrow(
        /sizeBytes/,
      );
    }
    for (const maxBytes of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES + 1,
    ]) {
      await expect(fetchFileTextPreview("bad", { sizeBytes: 1, maxBytes })).rejects.toThrow(/maxBytes/);
    }
    expect(calls).toBe(0);
  });

  it.each([
    { label: "below", sizeBytes: 3, expectedRange: "bytes=0-2", truncated: false, body: "abc" },
    { label: "equal", sizeBytes: 4, expectedRange: "bytes=0-3", truncated: false, body: "abcd" },
    { label: "above", sizeBytes: 5, expectedRange: "bytes=0-3", truncated: true, body: "abcd" },
  ])("requests the exact bounded range when size is $label the cap", async (testCase) => {
    storedToken = "preview-token";
    let captured: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      captured = { url, init };
      return Promise.resolve(
        new Response(testCase.body, {
          status: 206,
          headers: {
            "Content-Range": `bytes 0-${testCase.body.length - 1}/${testCase.sizeBytes}`,
          },
        }),
      );
    }) as unknown as typeof fetch;

    const result = await fetchFileTextPreview("file-1", {
      sizeBytes: testCase.sizeBytes,
      maxBytes: 4,
    });

    expect(captured?.url).toBe("/api/files/file-1/stream");
    const headers = new Headers(captured?.init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer preview-token");
    expect(headers.get("Range")).toBe(testCase.expectedRange);
    expect(captured?.init?.credentials).toBe("include");
    expect(result).toEqual({ text: testCase.body, truncated: testCase.truncated });
  });

  it("uses Content-Range total as independent truncation evidence", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response("abcd", {
          status: 206,
          headers: { "Content-Range": "bytes 0-3/12" },
        }),
      ),
    ) as unknown as typeof fetch;

    await expect(fetchFileTextPreview("file-1", { sizeBytes: 4, maxBytes: 4 })).resolves.toEqual({
      text: "abcd",
      truncated: true,
    });
  });

  it("bounds an ignored-Range 200 response, detects the extra byte, and cancels the stream", async () => {
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("abcdefghij"));
      },
      cancel() {
        cancelled += 1;
      },
    });
    globalThis.fetch = mock(() => Promise.resolve(new Response(body, { status: 200 }))) as unknown as typeof fetch;

    await expect(fetchFileTextPreview("file-1", { sizeBytes: 4, maxBytes: 4 })).resolves.toEqual({
      text: "abcd",
      truncated: true,
    });
    expect(cancelled).toBe(1);
  });

  it("throws ApiError for a non-success stream response", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(Response.json({ message: "File unavailable" }, { status: 404 })),
    ) as unknown as typeof fetch;

    await expect(fetchFileTextPreview("missing", { sizeBytes: 4, maxBytes: 4 })).rejects.toMatchObject({
      name: "ApiError",
      status: 404,
      message: "File unavailable",
    });
  });

  it("forwards caller abort and does not retry", async () => {
    let calls = 0;
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = fetchFileTextPreview("file-1", {
      sizeBytes: 4,
      maxBytes: 4,
      signal: controller.signal,
    });

    controller.abort(new DOMException("Preview closed", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  it("strips only an incomplete terminal UTF-8 sequence", async () => {
    const bytes = new Uint8Array([0x61, 0x62, 0x63, 0xf0, 0x9f]);
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(bytes, {
          status: 206,
          headers: { "Content-Range": "bytes 0-4/6" },
        }),
      ),
    ) as unknown as typeof fetch;

    await expect(fetchFileTextPreview("utf8", { sizeBytes: 6, maxBytes: 5 })).resolves.toEqual({
      text: "abc",
      truncated: true,
    });
  });
});
