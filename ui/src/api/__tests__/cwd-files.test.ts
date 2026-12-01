/**
 * cwd-files.ts — list / read / write the workspace.
 *
 * - listFiles: happy path (JSON tree) + schema mismatch.
 * - readFile: returns Blob + content-type from the response.
 * - writeFile: PUTs raw body + parses confirmation payload.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";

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

const {
  buildFileDownloadUrl,
  buildFileUrl,
  CwdFileRequestError,
  isCwdFileAccessDenied,
  isCwdFileAuthorizationFailure,
  isCwdFileChangedConflict,
  isCwdFileEditInProgress,
  isCwdFileMissing,
  isWorkspaceOnlyWrite,
  getFileShare,
  listFiles,
  probeFileExists,
  readFile,
  SESSION_FILE_CHANGED_CODE,
  SESSION_FILE_EDIT_IN_PROGRESS_CODE,
  SESSION_FILE_PARTIAL_COMMIT_CODE,
  SESSION_FILE_SYNC_FAILED_CODE,
  updateFileShare,
  writeFile,
} = await import("../cwd-files");

interface Captured {
  url: string;
  method: string;
  body: unknown;
  headers: Headers;
}

function jsonFetch(
  body: unknown,
  status = 200,
  contentType = "application/json",
  responseHeaders: Record<string, string> = {},
): {
  captures: Captured[];
  fetchMock: typeof fetch;
} {
  const captures: Captured[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    captures.push({ url, method: init?.method ?? "GET", body: init?.body, headers: new Headers(init?.headers) });
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "Content-Type": contentType, ...responseHeaders }),
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
      blob: () => Promise.resolve(new Blob([typeof body === "string" ? body : JSON.stringify(body)])),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

describe("listFiles", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns the parsed tree", async () => {
    const tree = [
      { path: "brief.md", size: 10, mime_type: "text/markdown", mtime_ms: 1 },
      { path: "design.md", size: 20, mime_type: "text/markdown", mtime_ms: 2 },
    ];
    const h = jsonFetch({ tree });
    globalThis.fetch = h.fetchMock;

    const files = await listFiles("S");
    expect(files).toHaveLength(2);
    expect(files[0]?.path).toBe("brief.md");
    expect(files[0]?.mimeType).toBe("text/markdown");
    expect(h.captures[0]?.url).toContain("/agent/sessions/S/files");
  });

  it("throws on schema mismatch", async () => {
    const h = jsonFetch({ tree: [{ path: "x.md" /* missing size/mime */ }] });
    globalThis.fetch = h.fetchMock;
    await expect(listFiles("S")).rejects.toThrow(/schema mismatch/);
  });
});

describe("readFile", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
  });

  it("returns blob + mime", async () => {
    const h = jsonFetch("<html />", 200, "text/html");
    globalThis.fetch = h.fetchMock;
    const r = await readFile("S", "index.html");
    expect(r.mimeType).toBe("text/html");
    expect(r.blob.size).toBeGreaterThan(0);
    expect(h.captures[0]?.url).toContain("/agent/sessions/S/files/index.html");
  });

  it("encodes path segments individually but keeps separators", async () => {
    const h = jsonFetch("ok", 200, "text/plain");
    globalThis.fetch = h.fetchMock;
    await readFile("S", "a b/c d/e f.html");
    expect(h.captures[0]?.url).toContain("/files/a%20b/c%20d/e%20f.html");
  });

  it("never puts the stored session token into a file URL", () => {
    globalThis.localStorage.setItem("somic_auth_token", "tok-123");
    const url = buildFileUrl("S", "images/generated hero.png");
    expect(url).toBe("http://localhost/api/agent/sessions/S/files/images/generated%20hero.png");
  });

  it("never puts the stored session token into a download URL", () => {
    globalThis.localStorage.setItem("somic_auth_token", "tok-123");
    const url = buildFileDownloadUrl("S", "deliverables/final bundle.zip");
    expect(url).toBe("http://localhost/api/agent/sessions/S/files/deliverables/final%20bundle.zip/download");
  });

  it("still authenticates file reads with the Authorization header", async () => {
    globalThis.localStorage.setItem("somic_auth_token", "tok-123");
    const h = jsonFetch("ok", 200, "text/plain");
    globalThis.fetch = h.fetchMock;
    await readFile("S", "notes.txt");
    expect(h.captures[0]?.url).not.toContain("access_token");
    expect(h.captures[0]?.headers.get("Authorization")).toBe("Bearer tok-123");
  });

  it("throws on non-2xx", async () => {
    const h = jsonFetch("not found", 404, "text/plain");
    globalThis.fetch = h.fetchMock;
    await expect(readFile("S", "missing.txt")).rejects.toThrow();
  });

  it("preserves the HTTP status and named error code", async () => {
    const h = jsonFetch(
      { error: "AuthorizationError", message: "You cannot read this file.", code: "FILE_FORBIDDEN" },
      403,
    );
    globalThis.fetch = h.fetchMock;
    const error = await readFile("S", "private.md").catch((reason) => reason);
    expect(error).toBeInstanceOf(CwdFileRequestError);
    expect(error.status).toBe(403);
    expect(error.code).toBe("FILE_FORBIDDEN");
    expect(error.message).toContain("You cannot read this file.");
    expect(error.message).not.toContain("AuthorizationError");
  });
});

describe("probeFileExists", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
  });

  it("uses a one-byte range read with the normal file authorization", async () => {
    const h = jsonFetch("x", 206, "image/png");
    globalThis.fetch = h.fetchMock;
    globalThis.localStorage.setItem("somic_auth_token", "tok-123");

    await expect(probeFileExists("S", "match-now.png")).resolves.toEqual({ exists: true });
    expect(h.captures[0]?.headers.get("Range")).toBe("bytes=0-0");
    expect(h.captures[0]?.headers.get("Authorization")).toBe("Bearer tok-123");
  });

  it("reports a miss with no reason when the 404 names no state", async () => {
    const h = jsonFetch("not found", 404, "text/plain");
    globalThis.fetch = h.fetchMock;
    await expect(probeFileExists("S", "missing.png")).resolves.toEqual({ exists: false, reason: null });
  });

  it("carries the server's miss reason so the toast can name the cause", async () => {
    const h = jsonFetch(
      { error: "WorkspaceFileMissError", code: "NOT_FOUND", reason: "workspace_gone_no_durable_copy" },
      404,
    );
    globalThis.fetch = h.fetchMock;
    await expect(probeFileExists("S", "index.html")).resolves.toEqual({
      exists: false,
      reason: "workspace_gone_no_durable_copy",
    });
  });

  it("drops a reason it does not recognize rather than showing an unknown identifier", async () => {
    const h = jsonFetch({ code: "NOT_FOUND", reason: "reason_from_a_newer_worker" }, 404);
    globalThis.fetch = h.fetchMock;
    await expect(probeFileExists("S", "index.html")).resolves.toEqual({ exists: false, reason: null });
  });

  it("recognizes an existing zero-byte file from its unsatisfiable range", async () => {
    const h = jsonFetch("", 416, "text/plain", { "Content-Range": "bytes */0" });
    globalThis.fetch = h.fetchMock;
    await expect(probeFileExists("S", "empty.html")).resolves.toEqual({ exists: true });
  });

  it("surfaces authorization failures", async () => {
    const h = jsonFetch("forbidden", 403, "text/plain");
    globalThis.fetch = h.fetchMock;
    await expect(probeFileExists("S", "private.png")).rejects.toThrow(/403/);
  });
});

describe("isCwdFileAuthorizationFailure", () => {
  it("accepts authentication and authorization failures but not an ordinary missing file", () => {
    expect(isCwdFileAuthorizationFailure(new CwdFileRequestError("unauthorized", 401))).toBe(true);
    expect(isCwdFileAuthorizationFailure(new CwdFileRequestError("forbidden", 403))).toBe(true);
    expect(isCwdFileAuthorizationFailure(new CwdFileRequestError("file missing", 404))).toBe(false);
  });
});

describe("isCwdFileAccessDenied", () => {
  it("accepts only a denied read, not an expired session", () => {
    expect(isCwdFileAccessDenied(new CwdFileRequestError("forbidden", 403))).toBe(true);
    expect(isCwdFileAccessDenied(new CwdFileRequestError("unauthorized", 401))).toBe(false);
    expect(isCwdFileAccessDenied(new CwdFileRequestError("file missing", 404))).toBe(false);
    expect(isCwdFileAccessDenied(new Error("forbidden"))).toBe(false);
  });
});

describe("file sharing", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("reads file share visibility", async () => {
    const h = jsonFetch({ path: "slides/slide-01/index.html", visibility: "team" });
    globalThis.fetch = h.fetchMock;
    const share = await getFileShare("S", "slides/slide-01/index.html");
    expect(share.visibility).toBe("team");
    expect(h.captures[0]?.url).toContain("/agent/sessions/S/file-shares/slides/slide-01/index.html");
  });

  it("updates file share visibility", async () => {
    const h = jsonFetch({ path: "slides/slide-01/index.html", visibility: "public" });
    globalThis.fetch = h.fetchMock;
    const share = await updateFileShare("S", "slides/slide-01/index.html", "public");
    expect(share.visibility).toBe("public");
    expect(h.captures[0]?.method).toBe("PATCH");
    expect(h.captures[0]?.body).toBe(JSON.stringify({ visibility: "public" }));
  });

  it("throws on malformed share response", async () => {
    const h = jsonFetch({ path: "index.html", visibility: "external" });
    globalThis.fetch = h.fetchMock;
    await expect(getFileShare("S", "index.html")).rejects.toThrow(/schema mismatch/);
  });
});

describe("writeFile", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("PUTs the raw body + returns confirmation", async () => {
    const h = jsonFetch({
      ok: true,
      path: "design.md",
      size: 12,
      mtime_ms: 33,
      persistence: "durable",
      durable_file_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      durable_version_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      durable_version_number: 7,
    });
    globalThis.fetch = h.fetchMock;
    const r = await writeFile("S", "design.md", "user edit");
    expect(r.ok).toBe(true);
    expect(r.path).toBe("design.md");
    expect(r.size).toBe(12);
    expect(r.persistence).toBe("durable");
    expect(r.durableFileId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(r.durableVersionId).toBe("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    expect(r.durableVersionNumber).toBe(7);
    expect(h.captures[0]?.method).toBe("PUT");
    expect(h.captures[0]?.body).toBe("user edit");
  });

  it("sends If-Match only for a conditional write, and names the changed-file refusal", async () => {
    const ok = jsonFetch({ ok: true, path: "index.html", size: 1, mtime_ms: 1, persistence: "workspace_only" });
    globalThis.fetch = ok.fetchMock;
    await writeFile("S", "index.html", "a");
    await writeFile("S", "index.html", "b", { ifMatch: "f".repeat(64) });
    expect(ok.captures[0]?.headers.get("If-Match")).toBeNull();
    expect(ok.captures[1]?.headers.get("If-Match")).toBe(`"${"f".repeat(64)}"`);

    globalThis.fetch = jsonFetch({ code: SESSION_FILE_CHANGED_CODE, message: "changed" }, 412).fetchMock;
    const refused = await writeFile("S", "index.html", "c", { ifMatch: "f".repeat(64) }).catch((e: unknown) => e);
    expect(isCwdFileChangedConflict(refused)).toBe(true);
    expect(isCwdFileChangedConflict(new CwdFileRequestError("busy", 409, SESSION_FILE_EDIT_IN_PROGRESS_CODE))).toBe(
      false,
    );
  });

  it("tells a gone file and a running agent turn apart from other refusals", () => {
    const missing = new CwdFileRequestError("gone", 404);
    const busy = new CwdFileRequestError("busy", 409, SESSION_FILE_EDIT_IN_PROGRESS_CODE);
    expect(isCwdFileMissing(missing)).toBe(true);
    expect(isCwdFileMissing(busy)).toBe(false);
    expect(isCwdFileEditInProgress(busy)).toBe(true);
    expect(isCwdFileEditInProgress(new CwdFileRequestError("conflict", 409))).toBe(false);
    expect(isCwdFileEditInProgress(missing)).toBe(false);
  });

  it("tells a save that made no Files version from a durable one", () => {
    const base = { ok: true as const, path: "index.html", size: 1, mtimeMs: 1 };
    expect(isWorkspaceOnlyWrite({ ...base, persistence: "workspace_only" })).toBe(true);
    expect(
      isWorkspaceOnlyWrite({
        ...base,
        persistence: "durable",
        durableFileId: "6b0d1c2e-4f3a-4b5c-8d9e-0a1b2c3d4e5f",
        durableVersionId: "7c1e2d3f-5a4b-4c6d-9e0f-1b2c3d4e5f60",
        durableVersionNumber: 2,
      }),
    ).toBe(false);
  });

  it("names the changed-file refusal with the server's own code", async () => {
    // The code crosses the worker/UI boundary; read the server literal rather than restating it.
    const source = await Bun.file(
      new URL("../../../../worker-engine/src/api/routes/agent-cwd-write-precondition.ts", import.meta.url).pathname,
    ).text();
    expect(source).toContain(`export const SESSION_FILE_CHANGED = "${SESSION_FILE_CHANGED_CODE}";`);
  });

  it("accepts a host-only platform-state write without durable identifiers", async () => {
    const h = jsonFetch({
      ok: true,
      path: ".context/current-chat/notes.md",
      size: 12,
      mtime_ms: 33,
      persistence: "workspace_only",
    });
    globalThis.fetch = h.fetchMock;

    const result = await writeFile("S", ".context/current-chat/notes.md", "user edit");

    expect(result).toEqual({
      ok: true,
      path: ".context/current-chat/notes.md",
      size: 12,
      mtimeMs: 33,
      persistence: "workspace_only",
    });
  });

  it("rejects fake durable identifiers on a workspace-only response", async () => {
    const h = jsonFetch({
      ok: true,
      path: ".context/current-chat/notes.md",
      size: 12,
      mtime_ms: 33,
      persistence: "workspace_only",
      durable_file_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      durable_version_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      durable_version_number: 7,
    });
    globalThis.fetch = h.fetchMock;

    await expect(writeFile("S", ".context/current-chat/notes.md", "user edit")).rejects.toThrow(/schema mismatch/);
  });

  it.each([
    "durable_file_id",
    "durable_version_id",
    "durable_version_number",
  ] as const)("rejects a durable response missing %s", async (missingField) => {
    const response = {
      ok: true,
      path: "design.md",
      size: 12,
      mtime_ms: 33,
      persistence: "durable",
      durable_file_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      durable_version_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      durable_version_number: 7,
    };
    delete response[missingField];
    const h = jsonFetch(response);
    globalThis.fetch = h.fetchMock;

    await expect(writeFile("S", "design.md", "user edit")).rejects.toThrow(/schema mismatch/);
  });

  it("throws on schema mismatch", async () => {
    const h = jsonFetch({ ok: true, path: "design.md" /* missing size/mtime */ });
    globalThis.fetch = h.fetchMock;
    await expect(writeFile("S", "design.md", "x")).rejects.toThrow(/schema mismatch/);
  });

  it("exposes named active, sync, and partial-commit save failures", async () => {
    for (const code of [
      SESSION_FILE_EDIT_IN_PROGRESS_CODE,
      SESSION_FILE_SYNC_FAILED_CODE,
      SESSION_FILE_PARTIAL_COMMIT_CODE,
    ]) {
      const h = jsonFetch({ error: "Save rejected", code }, 409);
      globalThis.fetch = h.fetchMock;
      const error = await writeFile("S", "design.md", "draft").catch((reason) => reason);
      expect(error).toBeInstanceOf(CwdFileRequestError);
      expect(error.code).toBe(code);
    }
  });
});
