/**
 * Sibling tests for embedText() — Feature 16, Reqs 1.6, 4.6.
 * Uses fetch mocking; does not hit OpenRouter.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { EmbeddingApiError, embedText, resolveEmbedConfig, resolveOptionalEmbedConfig } from "../embeddings.ts";

const TEST_CONFIG = {
  model: "openai/text-embedding-3-large",
  dimensions: 1536,
  apiKey: "test-key",
};

const originalFetch = globalThis.fetch;

function makeVec(dim: number): number[] {
  return Array.from({ length: dim }, (_, i) => i / dim);
}

function mockFetchOnce(handler: (req: Request) => Response | Promise<Response>): void {
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input.toString(), init);
    return handler(req);
  }) as unknown as typeof fetch;
}

describe("embedText", () => {
  beforeEach(() => {
    // restore between tests in case a test threw before setting its own mock
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("Req 1.6 — happy path: returns 1536d vector", async () => {
    mockFetchOnce(
      async () =>
        new Response(JSON.stringify({ data: [{ embedding: makeVec(1536) }], model: "openai/text-embedding-3-large" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const out = await embedText("hello", TEST_CONFIG);
    expect(out).toHaveLength(1536);
    expect(out[0]).toBe(0);
  });

  test("Req 1.6 — sends model + dimensions in body", async () => {
    let bodyCaptured: unknown = null;
    mockFetchOnce(async (req) => {
      bodyCaptured = await req.json();
      return new Response(JSON.stringify({ data: [{ embedding: makeVec(1536) }] }), { status: 200 });
    });

    await embedText("hello", TEST_CONFIG);
    expect(bodyCaptured).toEqual({
      model: "openai/text-embedding-3-large",
      input: "hello",
      dimensions: 1536,
    });
  });

  test("Req 1.6 — sends Bearer authorization header", async () => {
    const captured: { auth: string | null } = { auth: null };
    mockFetchOnce(async (req) => {
      captured.auth = req.headers.get("authorization");
      return new Response(JSON.stringify({ data: [{ embedding: makeVec(1536) }] }), { status: 200 });
    });

    await embedText("hello", TEST_CONFIG);
    expect(captured.auth).toBe("Bearer test-key");
  });

  test("Req 4.6 — non-2xx response throws EmbeddingApiError with status", async () => {
    mockFetchOnce(async () => new Response("upstream rate limit", { status: 503 }));

    let err: unknown = null;
    try {
      await embedText("hello", TEST_CONFIG);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EmbeddingApiError);
    expect((err as EmbeddingApiError).status).toBe(503);
  });

  test("Req 4.6 — AbortSignal cancellation surfaces as an Error", async () => {
    // Mock fetch to honour the AbortSignal — real fetch does, but the mock
    // would otherwise return its 100ms delayed Response regardless. We
    // mirror real fetch behaviour by rejecting on signal.aborted.
    mockFetchOnce((req) => {
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener("abort", onAbort, { once: true });
      });
    });

    const ctrl = new AbortController();
    const promise = embedText("hello", TEST_CONFIG, { signal: ctrl.signal });
    queueMicrotask(() => ctrl.abort());

    let err: unknown = null;
    try {
      await promise;
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toMatch(/AbortError|EmbeddingApiError/);
  });

  test("Req 4.6 — missing data[0].embedding throws EmbeddingApiError", async () => {
    mockFetchOnce(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));

    let err: unknown = null;
    try {
      await embedText("hello", TEST_CONFIG);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EmbeddingApiError);
    // Empty data array → schema validation fails on min(1)
    expect((err as Error).message).toMatch(/shape invalid|missing/i);
  });

  test("Req 1.6 — wrong-dimension vector throws (Matryoshka mismatch detection)", async () => {
    mockFetchOnce(async () => new Response(JSON.stringify({ data: [{ embedding: makeVec(3072) }] }), { status: 200 }));

    let err: unknown = null;
    try {
      await embedText("hello", TEST_CONFIG);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EmbeddingApiError);
    expect((err as Error).message).toMatch(/3072d.*1536d/);
  });

  test("rejects empty input string immediately (no API call)", async () => {
    let callCount = 0;
    mockFetchOnce(async () => {
      callCount++;
      return new Response("{}", { status: 200 });
    });

    let err: unknown = null;
    try {
      await embedText("", TEST_CONFIG);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EmbeddingApiError);
    expect(callCount).toBe(0);
  });
});

describe("resolveEmbedConfig", () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env = { ...originalEnv };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  test("uses defaults when only API key is set", () => {
    process.env.OPENROUTER_API_KEY = "k";
    delete process.env.RAG_EMBED_MODEL;
    delete process.env.RAG_EMBED_DIM;
    const cfg = resolveEmbedConfig();
    expect(cfg.model).toBe("openai/text-embedding-3-large");
    expect(cfg.dimensions).toBe(1536);
    expect(cfg.apiKey).toBe("k");
  });

  test("respects env overrides", () => {
    process.env.OPENROUTER_API_KEY = "k";
    process.env.RAG_EMBED_MODEL = "openai/text-embedding-3-small";
    process.env.RAG_EMBED_DIM = "512";
    const cfg = resolveEmbedConfig();
    expect(cfg.model).toBe("openai/text-embedding-3-small");
    expect(cfg.dimensions).toBe(512);
  });

  test("throws if OPENROUTER_API_KEY missing", () => {
    delete process.env.OPENROUTER_API_KEY;
    expect(() => resolveEmbedConfig()).toThrow(EmbeddingApiError);
  });

  test("optional variant is null without a key and equals resolveEmbedConfig with one", () => {
    delete process.env.OPENROUTER_API_KEY;
    expect(resolveOptionalEmbedConfig()).toBeNull();
    process.env.OPENROUTER_API_KEY = "";
    expect(resolveOptionalEmbedConfig()).toBeNull();
    process.env.OPENROUTER_API_KEY = "k";
    expect(resolveOptionalEmbedConfig()).toEqual(resolveEmbedConfig());
  });
});
