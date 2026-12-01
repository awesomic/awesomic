/**
 * `downloadProjectFilesArchive` — the wire contract for the bulk zip download.
 *
 * Three things here are load-bearing and easy to regress:
 *   - the body is snake_case (`file_ids` / `folder_ids`), as the worker parses;
 *   - the credential travels in the Authorization header, not a query param;
 *   - a failure keeps the server's own sentence, so the toast can say "the
 *     download limit is 250 MB" instead of "HTTP 413".
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";

const storage: Record<string, string> = {};
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key) => storage[key] ?? null,
  setItem: (key, value) => {
    storage[key] = value;
  },
  removeItem: (key) => {
    delete storage[key];
  },
  clear: () => {
    for (const key of Object.keys(storage)) delete storage[key];
  },
  key: () => null,
  length: 0,
} as Storage;
const { STORAGE_KEYS } = await import("../../lib/storage-keys");
storage[STORAGE_KEYS.authToken] = "test-token";

/**
 * The real `saveBlobAsFile` runs here against a minimal DOM rather than a
 * `mock.module`: Bun's module mocks are process-global, so mocking
 * `lib/download-files` from this file also replaced it inside that module's own
 * suite, which then tested the mock.
 */
const saved: { blob: Blob; filename: string }[] = [];
const realDocument = (globalThis as { document?: unknown }).document;
const realUrl = globalThis.URL;
const realLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
let pendingBlob: Blob | null = null;

Object.assign(globalThis, {
  document: {
    createElement: () => {
      const anchor = {
        href: "",
        download: "",
        rel: "",
        click: () => {
          saved.push({ blob: pendingBlob as Blob, filename: anchor.download });
        },
      };
      return anchor;
    },
    body: { appendChild: () => {}, removeChild: () => {} },
  },
  URL: Object.assign(class extends realUrl {}, {
    createObjectURL: (blob: Blob) => {
      pendingBlob = blob;
      return "blob:test/archive";
    },
    revokeObjectURL: () => {},
  }),
});

const { downloadProjectFilesArchive } = await import("../files");
const { ApiError } = await import("../client");

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const originalFetch = globalThis.fetch;
let captured: Captured | null = null;

function stubFetch(response: Response): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[key.toLowerCase()] = value;
    }
    captured = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    };
    return response;
  }) as typeof fetch;
}

function zipResponse(init: { fileCount: string; skippedCount: string; filename: string }): Response {
  return new Response(new Blob(["PK"]), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(init.filename)}`,
      "X-Archive-File-Count": init.fileCount,
      "X-Archive-Skipped-Count": init.skippedCount,
    },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  captured = null;
  saved.length = 0;
  pendingBlob = null;
});

afterAll(async () => {
  // `saveBlobAsFile` revokes on a 1000ms timer that reads the global `URL` when
  // it fires. Wait those timers out while this suite's stub is still installed,
  // or they land in the next file's recording stub and fail it there.
  await Bun.sleep(1_005);
  Object.assign(globalThis, { document: realDocument, URL: realUrl, localStorage: realLocalStorage });
});

describe("downloadProjectFilesArchive", () => {
  test("posts snake_case id lists with the bearer header", async () => {
    stubFetch(zipResponse({ fileCount: "3", skippedCount: "0", filename: "Acme-files.zip" }));

    const result = await downloadProjectFilesArchive({
      projectId: "project-1",
      fileIds: ["file-a", "file-b"],
      folderIds: ["folder-a"],
    });

    expect(captured?.method).toBe("POST");
    expect(captured?.url).toContain("/projects/project-1/files/archive");
    expect(captured?.body).toEqual({ file_ids: ["file-a", "file-b"], folder_ids: ["folder-a"] });
    expect(captured?.headers.authorization).toBe("Bearer test-token");
    // The token must never ride along in the URL, where proxies log it.
    expect(captured?.url).not.toContain("access_token");
    expect(result).toEqual({ fileCount: 3, skippedCount: 0, filename: "Acme-files.zip" });
  });

  test("always sends both keys, even when one side of the selection is empty", async () => {
    stubFetch(zipResponse({ fileCount: "1", skippedCount: "0", filename: "x.zip" }));

    await downloadProjectFilesArchive({ projectId: "project-1", fileIds: ["file-a"], folderIds: [] });

    expect(captured?.body).toEqual({ file_ids: ["file-a"], folder_ids: [] });
  });

  test("saves the blob under the server's filename", async () => {
    stubFetch(zipResponse({ fileCount: "2", skippedCount: "1", filename: "Ребрендинг-files.zip" }));

    const result = await downloadProjectFilesArchive({
      projectId: "project-1",
      fileIds: ["file-a"],
      folderIds: [],
    });

    expect(saved).toHaveLength(1);
    expect(saved[0]?.filename).toBe("Ребрендинг-files.zip");
    expect(result.skippedCount).toBe(1);
  });

  test("reports zero rather than NaN when the count headers are not exposed", async () => {
    stubFetch(
      new Response(new Blob(["PK"]), {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      }),
    );

    const result = await downloadProjectFilesArchive({ projectId: "p", fileIds: ["f"], folderIds: [] });

    expect(result.fileCount).toBe(0);
    expect(result.skippedCount).toBe(0);
    expect(result.filename).toBe("project-files.zip");
  });

  test("a 413 keeps the server's sentence on the thrown error", async () => {
    const message = "This selection is 412 MB. The download limit is 250 MB — pick fewer files.";
    stubFetch(
      new Response(JSON.stringify({ error: "WorkerError", code: "ARCHIVE_TOO_LARGE", message, statusCode: 413 }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const err = await downloadProjectFilesArchive({ projectId: "p", fileIds: ["f"], folderIds: [] }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ApiError);
    expect((err as InstanceType<typeof ApiError>).status).toBe(413);
    // `describeProjectFilesError` reads `body.message`; a bare
    // `new Error("HTTP 413")` here would lose the reason entirely.
    expect((err as InstanceType<typeof ApiError>).body).toMatchObject({ message, code: "ARCHIVE_TOO_LARGE" });
    expect(saved).toHaveLength(0);
  });

  test("a non-JSON error body still produces an ApiError rather than a parse crash", async () => {
    stubFetch(new Response("<html>502 Bad Gateway</html>", { status: 502 }));

    const err = await downloadProjectFilesArchive({ projectId: "p", fileIds: ["f"], folderIds: [] }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ApiError);
    expect((err as InstanceType<typeof ApiError>).status).toBe(502);
  });
});
