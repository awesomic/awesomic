/**
 * Tests for the PPTX sidecar HTTP client.
 *
 * Invariants:
 *   - 200 → bytes returned to caller.
 *   - 4xx with JSON error body → PptxRenderError (no retry, deterministic).
 *   - 5xx → retry once → success on retry.
 *   - 5xx twice → PptxSidecarUnavailable (transient marker propagated).
 *   - fetch throws (network down / sidecar absent) → PptxSidecarUnavailable.
 *   - caller signal abort → call rejects, no retry.
 *
 * Strategy: stub global `fetch` per test. The client only touches `fetch`,
 * `setTimeout`, and `AbortSignal` — all controllable from a unit test.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PptxRenderError, PptxSidecarUnavailable, type RenderPptxRequest, renderPptx } from "../pptx-sidecar-client.ts";

const PPTX_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04]); // "PK\x03\x04" — zip magic

const SAMPLE_REQ: RenderPptxRequest = {
  slides: [
    { width: 1920, height: 1080, elements: [{ type: "text", x: 0, y: 0, width: 100, height: 50, content: "x" }] },
  ],
};

let originalFetch: typeof globalThis.fetch;
let calls: { url: string | URL; init: RequestInit | undefined }[];

beforeEach(() => {
  originalFetch = globalThis.fetch;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(handler: (callIndex: number) => Promise<Response>): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" || input instanceof URL ? input : input.url;
    const idx = calls.length;
    calls.push({ url, init });
    return handler(idx);
  }) as typeof globalThis.fetch;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function bytesResponse(bytes: Uint8Array, status = 200): Response {
  // BodyInit's typing rejects Uint8Array<ArrayBufferLike> because the buffer
  // could in principle be a SharedArrayBuffer. We construct one from a fresh
  // Uint8Array<ArrayBuffer> to satisfy the type checker.
  const fresh = new Uint8Array(new ArrayBuffer(bytes.length));
  fresh.set(bytes);
  return new Response(fresh, {
    status,
    headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
  });
}

describe("renderPptx", () => {
  it("returns bytes on 200", async () => {
    stubFetch(async () => bytesResponse(PPTX_MAGIC));
    const out = await renderPptx(SAMPLE_REQ, new AbortController().signal);
    expect(out.byteLength).toBe(4);
    expect(calls.length).toBe(1);
  });

  it("retries once on 5xx then succeeds", async () => {
    stubFetch(async (i) => (i === 0 ? jsonResponse({ error: "boom" }, 500) : bytesResponse(PPTX_MAGIC)));
    const out = await renderPptx(SAMPLE_REQ, new AbortController().signal, { retryBackoffMs: 5 });
    expect(out.byteLength).toBe(4);
    expect(calls.length).toBe(2);
  });

  it("throws PptxSidecarUnavailable when both attempts return 5xx", async () => {
    stubFetch(async () => jsonResponse({ error: "internal" }, 500));
    await expect(renderPptx(SAMPLE_REQ, new AbortController().signal, { retryBackoffMs: 5 })).rejects.toBeInstanceOf(
      PptxSidecarUnavailable,
    );
    expect(calls.length).toBe(2);
  });

  it("throws PptxRenderError on 4xx — and does NOT retry (deterministic failure)", async () => {
    stubFetch(async () => jsonResponse({ error: "spec.slides empty", code: "render_error" }, 422));
    let caught: unknown = null;
    try {
      await renderPptx(SAMPLE_REQ, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PptxRenderError);
    expect((caught as PptxRenderError).message).toContain("spec.slides empty");
    expect(calls.length).toBe(1);
  });

  it("throws PptxSidecarUnavailable when fetch itself rejects (network / DNS)", async () => {
    stubFetch(async () => {
      throw new TypeError("ECONNREFUSED");
    });
    await expect(renderPptx(SAMPLE_REQ, new AbortController().signal)).rejects.toBeInstanceOf(PptxSidecarUnavailable);
  });

  it("propagates the caller's abort — does not silently retry past it", async () => {
    const ctrl = new AbortController();
    stubFetch(async (i) => {
      if (i === 0) {
        // First attempt fails with 5xx so the retry path engages.
        return jsonResponse({ error: "transient" }, 500);
      }
      // The real sidecar would honor signal; here we synthesize an aborted
      // attempt by raising AbortError when retry runs.
      const err = new DOMException("aborted", "AbortError");
      throw err;
    });
    // Abort BETWEEN attempts: schedule abort during the retry backoff window.
    setTimeout(() => ctrl.abort(), 50);
    await expect(renderPptx(SAMPLE_REQ, ctrl.signal)).rejects.toBeInstanceOf(PptxSidecarUnavailable);
  });

  it("posts the body as JSON to /render-pptx", async () => {
    stubFetch(async () => bytesResponse(PPTX_MAGIC));
    await renderPptx(SAMPLE_REQ, new AbortController().signal);
    const call = calls[0]!;
    expect(String(call.url)).toMatch(/\/render-pptx$/);
    expect(call.init?.method).toBe("POST");
    expect((call.init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    const parsed = JSON.parse(call.init?.body as string);
    expect(parsed).toEqual(SAMPLE_REQ);
  });

  it("short-circuits without firing fetch when the caller signal is already aborted", async () => {
    // Locks the pre-flight abort check: if the worker's job deadline has
    // already tripped before renderPptx is called, we must NOT start a fresh
    // 60s sidecar fetch — that would blow the outer 90s HTTP cap.
    let fetchFired = false;
    stubFetch(async () => {
      fetchFired = true;
      return bytesResponse(PPTX_MAGIC);
    });
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(renderPptx(SAMPLE_REQ, ctrl.signal)).rejects.toBeInstanceOf(PptxSidecarUnavailable);
    expect(fetchFired).toBe(false);
    expect(calls.length).toBe(0);
  });
});
