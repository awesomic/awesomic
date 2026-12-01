import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as v from "valibot";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { type FakeTimers, installFakeTimers } from "../../test-utils/fake-timers";
import { ApiError } from "../client";
import { buildExportFileUrl, downloadAgentSessionPresentation, downloadExportFile } from "../exports";
import { ExportFormatSchema } from "../schemas";

const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

let originalFetch: typeof fetch;
let originalCreateObjectUrl: typeof URL.createObjectURL;
let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
let originalDocument: typeof document | undefined;
let originalLocalStorage: Storage | undefined;
let calls: Array<{ input: RequestInfo | URL; init?: RequestInit }>;
let clicked: Array<{ href: string; download: string }>;
let revoked: string[];
let clock: FakeTimers | null;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalCreateObjectUrl = URL.createObjectURL;
  originalRevokeObjectUrl = URL.revokeObjectURL;
  originalDocument = globalThis.document;
  originalLocalStorage = globalThis.localStorage;
  calls = [];
  clicked = [];
  revoked = [];
  clock = null;
  const values = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  } as Storage;
  URL.createObjectURL = () => "blob:presentation";
  URL.revokeObjectURL = (url) => revoked.push(url);
  const body = {
    appendChild: () => undefined,
    removeChild: () => undefined,
  };
  globalThis.document = {
    body,
    createElement: () => {
      const anchor = {
        href: "",
        download: "",
        click() {
          clicked.push({ href: anchor.href, download: anchor.download });
        },
      };
      return anchor;
    },
  } as unknown as Document;
});

afterEach(() => {
  try {
    clock?.restore();
  } finally {
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    globalThis.document = originalDocument as Document;
    globalThis.localStorage = originalLocalStorage as Storage;
  }
});

function response(body: BodyInit | null, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

function stubFetch(result: Response | (() => Promise<Response>)): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return typeof result === "function" ? result() : result;
  }) as typeof fetch;
}

describe("downloadAgentSessionPresentation", () => {
  it("posts the exact session URL and snake-case body with cookie-only auth", async () => {
    clock = installFakeTimers();
    stubFetch(
      response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 200, {
        "Content-Type": PPTX_MIME,
        "Content-Disposition": 'attachment; filename="Deck.pptx"',
      }),
    );

    const result = await downloadAgentSessionPresentation({
      sessionId: SESSION_ID,
      bundleRoot: "decks/launch",
      fallbackFilename: "fallback.pptx",
    });

    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.input)).toBe(`/api/agent/sessions/${SESSION_ID}/presentation-export`);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("include");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ bundle_root: "decks/launch" }));
    expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(result).toEqual({ filename: "Deck.pptx", sizeBytes: 4 });
    expect(clicked).toEqual([{ href: "blob:presentation", download: "Deck.pptx" }]);
    // `saveBlobAsFile` revokes on a 1000ms timer — the delay the export path
    // always used, now shared by both. Waiting it out inside the case that
    // started it also stops a straggling revoke landing in the next case.
    clock.advanceBy(1_000);
    expect(revoked).toEqual(["blob:presentation"]);
  });

  it("adds a bearer header when the browser token exists without putting it in the URL", async () => {
    clock = installFakeTimers();
    localStorage.setItem(STORAGE_KEYS.authToken, "secret-token");
    stubFetch(response(new Uint8Array([1]), 200, { "Content-Type": PPTX_MIME }));
    await downloadAgentSessionPresentation({
      sessionId: SESSION_ID,
      bundleRoot: "",
      fallbackFilename: "fallback.pptx",
    });
    expect(String(calls[0]?.input)).not.toContain("secret-token");
    expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer secret-token");
    // `saveBlobAsFile` revokes on a 1000ms timer — the delay the export path
    // always used, now shared by both. Waiting it out inside the case that
    // started it also stops a straggling revoke landing in the next case.
    clock.advanceBy(1_000);
    expect(revoked).toEqual(["blob:presentation"]);
  });

  it("rejects wrong MIME, empty blobs, and non-2xx responses", async () => {
    stubFetch(response("not pptx", 200, { "Content-Type": "text/plain" }));
    await expect(
      downloadAgentSessionPresentation({ sessionId: SESSION_ID, bundleRoot: "", fallbackFilename: "x.pptx" }),
    ).rejects.toThrow(/PowerPoint/);

    stubFetch(response(new Uint8Array(), 200, { "Content-Type": PPTX_MIME }));
    await expect(
      downloadAgentSessionPresentation({ sessionId: SESSION_ID, bundleRoot: "", fallbackFilename: "x.pptx" }),
    ).rejects.toThrow(/empty/);

    stubFetch(response(JSON.stringify({ code: "PRESENTATION_SOURCE_INVALID", message: "invalid" }), 422));
    let caught: unknown;
    try {
      await downloadAgentSessionPresentation({ sessionId: SESSION_ID, bundleRoot: "", fallbackFilename: "x.pptx" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ status: 422, body: { code: "PRESENTATION_SOURCE_INVALID", message: "invalid" } });
  });

  it("forwards caller abort and never retries automatically", async () => {
    const controller = new AbortController();
    stubFetch(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await expect(
      downloadAgentSessionPresentation({
        sessionId: SESSION_ID,
        bundleRoot: "",
        fallbackFilename: "x.pptx",
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("buildExportFileUrl", () => {
  it("keeps every legacy export URL unchanged", () => {
    expect(buildExportFileUrl("abc", "zip")).toBe("/api/export/abc/zip/file");
    expect(buildExportFileUrl("xyz", "pdf")).toBe("/api/export/xyz/pdf/file");
    expect(buildExportFileUrl("abc", "pptx_screens")).toBe("/api/export/abc/pptx_screens/file");
    expect(buildExportFileUrl("abc", "pptx_editable")).toBe("/api/export/abc/pptx_editable/file");
  });

  it("exercises the production Content-Disposition parser through the legacy downloader", async () => {
    clock = installFakeTimers();
    stubFetch(response("pdf", 200, { "Content-Disposition": "attachment; filename=Final.pdf; charset=utf-8" }));
    await downloadExportFile({ runId: "abc", format: "pdf", fallbackFilename: "fallback.pdf" });
    expect(clicked).toEqual([{ href: "blob:presentation", download: "Final.pdf" }]);
    clock.advanceBy(1_000);
    expect(revoked).toEqual(["blob:presentation"]);
  });
});

describe("ExportFormatSchema", () => {
  it("accepts every active export format and rejects unknowns", () => {
    for (const format of [
      "zip",
      "pdf",
      "pptx_screens",
      "pptx_editable",
      "standalone_html",
      "claude_code_handoff",
      "canva",
    ]) {
      expect(v.is(ExportFormatSchema, format)).toBe(true);
    }
    expect(v.is(ExportFormatSchema, "pptx")).toBe(false);
    expect(v.is(ExportFormatSchema, "unknown")).toBe(false);
  });
});
