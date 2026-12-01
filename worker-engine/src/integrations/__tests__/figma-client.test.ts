import { afterEach, describe, expect, it, mock } from "bun:test";
import {
  canonicalFigmaUrl,
  exportFigmaImages,
  FigmaApiError,
  fetchFigmaFile,
  fetchFigmaMetadata,
  fetchFigmaOEmbed,
  figmaRestFetch,
  parseFigmaUrl,
} from "../figma-client";

const noSleep = () => Promise.resolve();

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("parseFigmaUrl", () => {
  it("accepts /file/ URL", () => {
    expect(parseFigmaUrl("https://www.figma.com/file/abc123XYZ45/My-Logo")).toEqual({
      fileKey: "abc123XYZ45",
      nodeId: null,
      kind: "file",
    });
  });

  it("accepts /design/ URL (new Figma URL shape)", () => {
    expect(parseFigmaUrl("https://www.figma.com/design/key12345678/Brand-Kit?t=foo")).toEqual({
      fileKey: "key12345678",
      nodeId: null,
      kind: "design",
    });
  });

  it("accepts /proto/ and /board/", () => {
    expect(parseFigmaUrl("https://www.figma.com/proto/key12345678/Prototype")?.kind).toBe("proto");
    expect(parseFigmaUrl("https://www.figma.com/board/key12345678/Board")?.kind).toBe("board");
  });

  it("extracts node-id when present", () => {
    expect(parseFigmaUrl("https://www.figma.com/file/abc123XYZ45/X?node-id=12-345")?.nodeId).toBe("12-345");
    expect(parseFigmaUrl("https://www.figma.com/file/abc123XYZ45/X?node-id=12:345")?.nodeId).toBe("12:345");
  });

  it("rejects malformed node-id", () => {
    expect(parseFigmaUrl("https://www.figma.com/file/abc123XYZ45/X?node-id=not_a_node")?.nodeId).toBeNull();
  });

  it("rejects non-figma host", () => {
    expect(parseFigmaUrl("https://figma.evil.com/file/abc123XYZ45/X")).toBeNull();
    expect(parseFigmaUrl("https://notfigma.com/file/abc123XYZ45/X")).toBeNull();
  });

  it("rejects junk URLs", () => {
    expect(parseFigmaUrl("not a url")).toBeNull();
    expect(parseFigmaUrl("https://www.figma.com/")).toBeNull();
    expect(parseFigmaUrl("https://www.figma.com/community/file/123")).toBeNull();
  });

  it("rejects too-short file keys (paste-poison guard)", () => {
    expect(parseFigmaUrl("https://www.figma.com/file/abc/X")).toBeNull();
  });

  it("strips spaces but keeps the rest", () => {
    expect(parseFigmaUrl("   https://www.figma.com/file/abc123XYZ45/X   ")?.fileKey).toBe("abc123XYZ45");
  });
});

describe("canonicalFigmaUrl", () => {
  it("produces a stable URL ignoring query string + slug", () => {
    const parts = parseFigmaUrl("https://www.figma.com/design/key12345678/Slug-Differs?node-id=1-2&t=foo");
    if (!parts) throw new Error("parse failed");
    expect(canonicalFigmaUrl(parts)).toBe("https://www.figma.com/design/key12345678");
  });
});

describe("fetchFigmaOEmbed", () => {
  it("returns null on non-200", async () => {
    globalThis.fetch = mock(async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    expect(await fetchFigmaOEmbed({ url: "https://www.figma.com/file/abc123XYZ45/X" })).toBeNull();
  });

  it("parses title + thumbnail_url + author_name", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            title: "Hero Mockup",
            thumbnail_url: "https://figma-cdn.example/thumb.png",
            author_name: "Designer Bob",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ) as unknown as typeof fetch;
    const r = await fetchFigmaOEmbed({ url: "https://www.figma.com/file/abc123XYZ45/X" });
    expect(r).toEqual({
      title: "Hero Mockup",
      thumbnailUrl: "https://figma-cdn.example/thumb.png",
      authorName: "Designer Bob",
    });
  });

  it("returns null when title is missing (malformed response)", async () => {
    globalThis.fetch = mock(
      async () => new Response(JSON.stringify({ thumbnail_url: "x" }), { status: 200 }),
    ) as unknown as typeof fetch;
    expect(await fetchFigmaOEmbed({ url: "https://www.figma.com/file/abc123XYZ45/X" })).toBeNull();
  });
});

describe("fetchFigmaFile", () => {
  it("walks document.children to flatten top-level frames", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            name: "Brand kit",
            lastModified: "2026-05-01T10:00:00Z",
            thumbnailUrl: "https://t/x.png",
            version: "999",
            document: {
              children: [
                {
                  id: "page1",
                  name: "Logos",
                  type: "CANVAS",
                  children: [
                    { id: "1:2", name: "Wordmark", type: "FRAME" },
                    { id: "1:3", name: "Mark", type: "COMPONENT" },
                    { id: "1:4", name: "Notes", type: "TEXT" },
                    { id: "1:5", name: "Spacer", type: "LINE" }, // filtered out
                  ],
                },
                {
                  id: "page2",
                  name: "Colors",
                  type: "CANVAS",
                  children: [
                    { id: "2:1", name: "Palette", type: "COMPONENT_SET" },
                    { id: "2:2", name: "Logo Union", type: "BOOLEAN_OPERATION" },
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    const { meta, frames } = await fetchFigmaFile({ fileKey: "abc123XYZ45", pat: "pat" });
    expect(meta.name).toBe("Brand kit");
    expect(meta.frameCount).toBe(5);
    expect(frames.map((f) => f.path)).toEqual([
      "Logos / Wordmark",
      "Logos / Mark",
      "Logos / Notes",
      "Colors / Palette",
      "Colors / Logo Union",
    ]);
  });

  it("throws FigmaApiError on 403", async () => {
    globalThis.fetch = mock(async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    await expect(fetchFigmaFile({ fileKey: "abc123XYZ45", pat: "pat" })).rejects.toBeInstanceOf(FigmaApiError);
  });
});

describe("exportFigmaImages", () => {
  it("returns the images map", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(JSON.stringify({ err: null, images: { "1:2": "https://cdn/x.png", "1:3": null } }), {
          status: 200,
        }),
    ) as unknown as typeof fetch;
    const r = await exportFigmaImages({ fileKey: "abc123XYZ45", nodeIds: ["1:2", "1:3"], pat: "pat" });
    // Nulls are filtered (Figma returns null when render fails for one id).
    expect(r.images).toEqual({ "1:2": "https://cdn/x.png" });
  });

  it("refuses huge batches", async () => {
    await expect(
      exportFigmaImages({ fileKey: "abc123XYZ45", nodeIds: Array(101).fill("1:1"), pat: "pat" }),
    ).rejects.toThrow(/batch larger than 100/);
  });

  it("no-op on empty batch", async () => {
    globalThis.fetch = mock(async () => {
      throw new Error("should not fetch");
    }) as unknown as typeof fetch;
    expect(await exportFigmaImages({ fileKey: "abc123XYZ45", nodeIds: [], pat: "pat" })).toEqual({ images: {} });
  });
});

describe("figmaRestFetch retry/backoff", () => {
  it("retries on 429 and succeeds on second attempt", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({ name: "ok" }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await figmaRestFetch<{ name: string }>({
      path: "/v1/files/x",
      pat: "p",
      sleepImpl: noSleep,
      fetchImpl,
    });

    expect(calls).toBe(2);
    expect(result.name).toBe("ok");
  });

  it("retries on 500/502/503/504 transient failures", async () => {
    for (const status of [500, 502, 503, 504]) {
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        if (calls === 1) return new Response("transient", { status });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await figmaRestFetch<{ ok: boolean }>({
        path: "/v1/files/x",
        pat: "p",
        sleepImpl: noSleep,
        fetchImpl,
      });

      expect(calls).toBe(2);
      expect(result.ok).toBe(true);
    }
  });

  it("does NOT retry on 4xx caller errors (403, 404)", async () => {
    for (const status of [400, 401, 403, 404]) {
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        return new Response("nope", { status });
      }) as unknown as typeof fetch;

      await expect(
        figmaRestFetch({ path: "/v1/files/x", pat: "p", sleepImpl: noSleep, fetchImpl }),
      ).rejects.toBeInstanceOf(FigmaApiError);
      expect(calls).toBe(1);
    }
  });

  it("exhausts retries on persistent 429 and throws", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("limited", { status: 429 });
    }) as unknown as typeof fetch;

    await expect(
      figmaRestFetch({ path: "/v1/files/x", pat: "p", sleepImpl: noSleep, fetchImpl }),
    ).rejects.toBeInstanceOf(FigmaApiError);
    // 1 attempt + 3 retries.
    expect(calls).toBe(4);
  });

  it("honors Retry-After header within sane bounds", async () => {
    const waits: number[] = [];
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "retry-after": "5" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    await figmaRestFetch({
      path: "/v1/files/x",
      pat: "p",
      sleepImpl: async (ms) => {
        waits.push(ms);
      },
      fetchImpl,
    });

    expect(waits).toEqual([5_000]);
  });

  it("respects maxAttempts=1 — fails on first 429 without retrying", async () => {
    // User-facing route path: skip the 23s retry chain so add-file falls
    // through to oEmbed immediately when Figma rate-limits the team PAT.
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("rate limited", { status: 429 });
    }) as unknown as typeof fetch;
    await expect(
      figmaRestFetch({
        path: "/v1/files/x",
        pat: "p",
        maxAttempts: 1,
        sleepImpl: noSleep,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);
  });

  it("surfaces the last retryable status when signal aborts during backoff sleep", async () => {
    // Reproduce the production failure: Figma returns 429, retry sleep is
    // running, caller's AbortSignal fires before the sleep wakes. Without
    // racedSleep, the next fetch would throw AbortError and silently bypass
    // the 429 status. With it, lastErr (429) propagates so callers can
    // status-fallback (e.g. fetchFigmaMetadata → oEmbed).
    const fetchImpl = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
    const controller = new AbortController();
    await expect(
      figmaRestFetch({
        path: "/v1/files/x",
        pat: "p",
        signal: controller.signal,
        sleepImpl: async () => {
          controller.abort();
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
        },
        fetchImpl,
      }),
    ).rejects.toMatchObject({ status: 429 });
  });
});

describe("fetchFigmaMetadata", () => {
  it("uses REST when a token is present", async () => {
    let called = "";
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      called = input.toString();
      return new Response(JSON.stringify({ name: "X", document: { children: [] } }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await fetchFigmaMetadata({
      url: "https://www.figma.com/file/abc123XYZ45/X",
      fileKey: "abc123XYZ45",
      token: "pat-value",
    });
    expect(r?.source).toBe("rest");
    expect(called).toContain("api.figma.com");
  });

  it("falls back to oembed when no token is present", async () => {
    let called = "";
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      called = input.toString();
      return new Response(JSON.stringify({ title: "X", thumbnail_url: "u" }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await fetchFigmaMetadata({
      url: "https://www.figma.com/file/abc123XYZ45/X",
      fileKey: "abc123XYZ45",
      token: null,
    });
    expect(r?.source).toBe("oembed");
    expect(called).toContain("figma.com/api/oembed");
  });

  it("falls back to oembed when REST returns 403 (token lacks access)", async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls += 1;
      if (calls === 1) return new Response("nope", { status: 403 });
      return new Response(JSON.stringify({ title: "Public Title", thumbnail_url: "u" }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await fetchFigmaMetadata({
      url: "https://www.figma.com/file/abc123XYZ45/X",
      fileKey: "abc123XYZ45",
      token: "bad-pat",
    });
    expect(r?.source).toBe("oembed");
    expect(r?.meta.name).toBe("Public Title");
  });

  it("returns null when nothing has metadata", async () => {
    globalThis.fetch = mock(async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    const r = await fetchFigmaMetadata({
      url: "https://www.figma.com/file/abc123XYZ45/X",
      fileKey: "abc123XYZ45",
      token: null,
    });
    expect(r).toBeNull();
  });

  it("falls back to oembed when REST throws AbortError (deadline drained)", async () => {
    // Mirrors the production trace: Figma 429s the team's PAT, retry chain
    // drains the route's 15s AbortSignal, REST surfaces an AbortError. The
    // user-facing add-file flow must still complete with a public thumbnail
    // instead of 500.
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.includes("api.figma.com")) {
        throw new DOMException("Aborted", "AbortError");
      }
      return new Response(JSON.stringify({ title: "Public Fallback", thumbnail_url: "u" }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await fetchFigmaMetadata({
      url: "https://www.figma.com/file/abc123XYZ45/X",
      fileKey: "abc123XYZ45",
      token: "good-pat",
    });
    expect(r?.source).toBe("oembed");
    expect(r?.meta.name).toBe("Public Fallback");
  });
});
