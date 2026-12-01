import { afterEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const {
  FreezeRejectedError,
  createTrendPreviewLink,
  fetchAll,
  fetchGalleryItemFiles,
  fetchPublished,
  rerunCover,
  submitGeneration,
  trendMediaValidationError,
} = await import("../gallery");

const renderId = "22222222-2222-4222-8222-222222222222";

function publicItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    title: "Ready",
    category: "landing-page",
    thumbnail_url: null,
    access_type: "free",
    sort_order: 1,
    created_at: "2026-08-31T00:00:00Z",
    cover_video_url: `/api/artifacts/gallery-covers/${renderId}/cover.mp4`,
    cover_poster_url: `/api/artifacts/gallery-covers/${renderId}/poster.jpg`,
    cover_generation: 1,
    ...overrides,
  };
}

interface Captured {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: BodyInit | null | undefined;
}

function mockFetch(responseBody: unknown, status = 200): { capture: () => Captured | null; fetchMock: typeof fetch } {
  const box: { value: Captured | null } = { value: null };
  const fn = mock((url: string, init?: RequestInit) => {
    box.value = { url, method: init?.method, headers: new Headers(init?.headers), body: init?.body };
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(responseBody),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { capture: () => box.value, fetchMock: fn };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("fetchPublished category options", () => {
  it("passes through well-formed options and drops a malformed list whole", async () => {
    const options = [
      { slug: "landing-page", label: "Landing page", published: true },
      { slug: "videos", label: "Videos", published: false },
    ];
    globalThis.fetch = mockFetch({
      items: [],
      total: 0,
      categories: ["landing-page", "videos"],
      categoryOptions: options,
    }).fetchMock;
    expect((await fetchPublished()).categoryOptions).toEqual(options);

    globalThis.fetch = mockFetch({
      items: [],
      total: 0,
      categories: ["landing-page"],
      categoryOptions: [{ slug: "landing-page", label: "Landing page" }],
    }).fetchMock;
    const result = await fetchPublished();
    expect(result.categories).toEqual(["landing-page"]);
    expect(result.categoryOptions).toBeUndefined();
  });
});

describe("rerunCover", () => {
  it("posts the caller-owned idempotency key and converts the L1 response once", async () => {
    const h = mockFetch(
      {
        cover_render: { id: renderId, generation: 2, status: "queued", error_code: null },
        idempotency_replay: false,
      },
      202,
    );
    globalThis.fetch = h.fetchMock;

    const result = await rerunCover("item-1", "rerun-item-1");

    expect(h.capture()?.url).toContain("/admin/gallery/item-1/cover/rerun");
    expect(h.capture()?.method).toBe("POST");
    expect(h.capture()?.headers.get("Idempotency-Key")).toBe("rerun-item-1");
    expect(result).toEqual({
      coverRender: { id: renderId, generation: 2, status: "queued", errorCode: null },
      idempotencyReplay: false,
    });
  });

  it("rejects malformed nested receipts before returning ownership state", async () => {
    const h = mockFetch({
      cover_render: { id: "not-a-render", generation: 0, status: "mystery", error_code: { secret: true } },
      idempotency_replay: false,
    });
    globalThis.fetch = h.fetchMock;

    await expect(rerunCover("item-1", "rerun-item-1")).rejects.toThrow("Invalid gallery cover rerun response");
  });
});

describe("submitGeneration freeze rejections", () => {
  const input = {
    url: "https://studio.test/share/agent/s/preview?file=index.html",
    title: "X",
    category: "landing-page",
  };

  it("turns the 400 rejections into a typed error naming each reference", async () => {
    const h = mockFetch(
      {
        error: "ValidationError",
        code: "VALIDATION_ERROR",
        message: "This page can't be frozen into a showcase yet",
        statusCode: 400,
        rejections: [
          { code: "GALLERY_PREFLIGHT_ROOT_ABSOLUTE", ref: "/favicon.ico", referenced_from: "index.html" },
          { code: "GALLERY_PREFLIGHT_REJECTED_SCHEME", ref: "file:///a.png", referenced_from: "a.css", scheme: "file" },
          { nonsense: true },
        ],
      },
      400,
    );
    globalThis.fetch = h.fetchMock;

    const err = await submitGeneration(input).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FreezeRejectedError);
    expect((err as InstanceType<typeof FreezeRejectedError>).rejections).toEqual([
      { code: "GALLERY_PREFLIGHT_ROOT_ABSOLUTE", ref: "/favicon.ico", referencedFrom: "index.html" },
      { code: "GALLERY_PREFLIGHT_REJECTED_SCHEME", ref: "file:///a.png", referencedFrom: "a.css", scheme: "file" },
    ]);
  });

  it("leaves other 400s as the ordinary API error", async () => {
    const h = mockFetch({ error: "ValidationError", code: "VALIDATION_ERROR", message: "Title is required" }, 400);
    globalThis.fetch = h.fetchMock;

    const err = await submitGeneration(input).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(FreezeRejectedError);
    expect((err as Error).message).toBe("Title is required");
  });
});

describe("fetchPublished query building", () => {
  it("sends no pagination params when called bare", async () => {
    const h = mockFetch({ items: [], total: 0 });
    globalThis.fetch = h.fetchMock;

    await fetchPublished();

    const url = h.capture()?.url ?? "";
    expect(url).toContain("/trends");
    expect(url).not.toContain("offset=");
    expect(url).not.toContain("sort=");
    expect(url).not.toContain("limit=");
  });

  it("serializes sort, offset and limit for a paged request", async () => {
    const h = mockFetch({ items: [], total: 58 });
    globalThis.fetch = h.fetchMock;

    const res = await fetchPublished({ sort: "newest", offset: 48, limit: 48 });

    const url = h.capture()?.url ?? "";
    expect(url).toContain("sort=newest");
    expect(url).toContain("offset=48");
    expect(url).toContain("limit=48");
    // total flows through case conversion unchanged and drives "has more".
    expect(res.total).toBe(58);
  });

  it("sends search and tag for the server to match", async () => {
    const h = mockFetch({ items: [], total: 0 });
    globalThis.fetch = h.fetchMock;

    await fetchPublished({ category: "apps", q: "50%_off", tag: "saas" });

    const params = new URL(h.capture()?.url ?? "", "http://x").searchParams;
    expect(params.get("category")).toBe("apps");
    expect(params.get("q")).toBe("50%_off");
    expect(params.get("tag")).toBe("saas");
  });

  it("sends the same filter to the admin inventory instead of filtering on the client", async () => {
    const h = mockFetch({ items: [] });
    globalThis.fetch = h.fetchMock;

    await fetchAll({ q: "hero", tag: "saas" });
    expect(h.capture()?.url ?? "").toMatch(/\/admin\/gallery\?q=hero&tag=saas$/);
    await fetchAll();
    expect(h.capture()?.url ?? "").toMatch(/\/admin\/gallery$/);
  });

  it("keeps offset=0 (not dropped as falsy) so the first page is explicit", async () => {
    const h = mockFetch({ items: [], total: 0 });
    globalThis.fetch = h.fetchMock;

    await fetchPublished({ offset: 0, limit: 48 });

    expect(h.capture()?.url ?? "").toContain("offset=0");
  });

  it("fails malformed public cover projections closed while retaining valid rows", async () => {
    const h = mockFetch({
      items: [
        publicItem(),
        publicItem({
          id: "external",
          cover_video_url: "https://tracker.example/cover.mp4",
        }),
        publicItem({
          id: "mismatched",
          cover_poster_url: "/api/artifacts/gallery-covers/33333333-3333-4333-8333-333333333333/poster.jpg",
        }),
        publicItem({ id: "bad-generation", cover_generation: 0 }),
      ],
      total: 4,
    });
    globalThis.fetch = h.fetchMock;

    const result = await fetchPublished();

    expect(result.items[0]).toMatchObject({
      coverVideoUrl: `/api/artifacts/gallery-covers/${renderId}/cover.mp4`,
      coverPosterUrl: `/api/artifacts/gallery-covers/${renderId}/poster.jpg`,
      coverGeneration: 1,
    });
    for (const item of result.items.slice(1)) {
      expect(item.coverVideoUrl).toBeNull();
      expect(item.coverPosterUrl).toBeNull();
      expect(item.coverGeneration).toBeNull();
    }
  });

  it("accepts only exact same-origin direct-media projections whose kind matches the extension", async () => {
    const itemId = "55555555-5555-4555-8555-555555555555";
    const assetId = "44444444-4444-4444-8444-444444444444";
    const h = mockFetch({
      items: [
        publicItem({ id: itemId, asset_url: `/api/trends/${itemId}/uploads/${assetId}.webp`, asset_kind: "image" }),
        publicItem({ id: itemId, asset_url: `/api/trends/${itemId}/uploads/${assetId}.mp4`, asset_kind: "video" }),
        publicItem({
          id: "external",
          asset_url: "https://tracker.example/asset.webp",
          asset_kind: "image",
          thumbnail_url: "https://tracker.example/asset.webp",
        }),
        publicItem({ id: "mismatch", asset_url: `/api/trends/${itemId}/uploads/${assetId}.mp4`, asset_kind: "image" }),
        publicItem({ id: renderId, asset_url: `/api/trends/${itemId}/uploads/${assetId}.webp`, asset_kind: "image" }),
      ],
      total: 5,
    });
    globalThis.fetch = h.fetchMock;

    const result = await fetchPublished();

    expect(result.items[0]).toMatchObject({
      directMediaUrl: `/api/trends/${itemId}/uploads/${assetId}.webp`,
      directMediaType: "image",
    });
    expect(result.items[1]).toMatchObject({
      directMediaUrl: `/api/trends/${itemId}/uploads/${assetId}.mp4`,
      directMediaType: "video",
    });
    for (const item of result.items.slice(2)) {
      expect(item.directMediaUrl).toBeNull();
      expect(item.directMediaType).toBeNull();
    }
    expect(result.items[2]?.thumbnailUrl).toBeNull();
  });
});

describe("Trend media validation", () => {
  it("rejects unsupported, empty, and oversized media before a request", () => {
    expect(trendMediaValidationError(new File(["x"], "asset.svg", { type: "image/svg+xml" }))).toContain("Choose");
    expect(trendMediaValidationError(new File([], "empty.png", { type: "image/png" }))).toContain("empty");
    expect(
      trendMediaValidationError(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "large.png", { type: "image/png" })),
    ).toContain("10 MB");
  });
});

const social = await import("../gallery");

describe("trends social contract", () => {
  it("treats a trend as the viewer's own from an owner view or the server's submitted_by_viewer", () => {
    const item = { id: "item-1" } as Parameters<typeof social.viewerOwnsTrend>[0];
    expect(social.viewerOwnsTrend(item, true)).toBe(true);
    expect(social.viewerOwnsTrend({ ...item, submittedByViewer: true }, false)).toBe(true);
    expect(social.viewerOwnsTrend({ ...item, submittedByViewer: false }, false)).toBe(false);
    expect(social.viewerOwnsTrend(item, false)).toBe(false);
  });

  it("parses like, submitter and model fields with safe defaults", async () => {
    globalThis.fetch = mockFetch({
      items: [
        publicItem({
          like_count: 3,
          liked_by_me: true,
          submitted_by_viewer: true,
          copy_count: 2,
          models: ["claude-code", 5],
        }),
        publicItem({ id: "item-2", like_count: -1, copy_count: "4" }),
      ],
      total: 2,
    }).fetchMock;
    const { items } = await fetchPublished({ model: "claude-code" });
    expect(items[0]).toMatchObject({
      likedByMe: true,
      submittedByViewer: true,
      models: ["claude-code"],
    });
    expect(items[1]).toMatchObject({
      likedByMe: false,
      submittedByViewer: false,
      models: [],
    });
  });

  it("writes the model filter into the list query", async () => {
    const { capture, fetchMock } = mockFetch({ items: [], total: 0 });
    globalThis.fetch = fetchMock;
    await fetchPublished({ model: "google/veo-3.1-lite", tag: "saas" });
    const url = new URL(capture()?.url ?? "", "http://localhost");
    expect(url.searchParams.get("model")).toBe("google/veo-3.1-lite");
    expect(url.searchParams.get("tag")).toBe("saas");
  });

  it("likes and unlikes through one path and reads the new state", async () => {
    const liked = mockFetch({ liked: true, like_count: 8 });
    globalThis.fetch = liked.fetchMock;
    expect(await social.likeTrend("item-1")).toEqual({ liked: true });
    expect(liked.capture()?.method).toBe("POST");
    expect(liked.capture()?.url).toContain("/trends/item-1/like");

    const unliked = mockFetch({ liked: false, like_count: 7 });
    globalThis.fetch = unliked.fetchMock;
    expect(await social.unlikeTrend("item-1")).toEqual({ liked: false });
    expect(unliked.capture()?.method).toBe("DELETE");
  });

  it("reads sections, the liked list and similar trends as parsed items", async () => {
    globalThis.fetch = mockFetch({
      sections: [{ slug: "apps", label: "Apps", total: 9, items: [publicItem({ like_count: 1 })] }],
    }).fetchMock;
    const { sections } = await social.fetchTrendSections({ per: 6 });
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ slug: "apps", label: "Apps", total: 9 });
    expect(sections[0]?.items[0]?.id).toBe("item-1");

    const liked = mockFetch({ items: [publicItem()], total: 1 });
    globalThis.fetch = liked.fetchMock;
    expect((await social.fetchLikedTrends({ offset: 0, limit: 24 })).total).toBe(1);
    expect(liked.capture()?.url).toContain("/me/liked-trends?offset=0&limit=24");

    const similar = mockFetch({ items: [publicItem()] });
    globalThis.fetch = similar.fetchMock;
    expect((await social.fetchSimilarTrends("item-1", { limit: 6 })).items).toHaveLength(1);
    expect(similar.capture()?.url).toContain("/trends/item-1/similar?limit=6");
  });

  it("detects models, posts the url, and sends category order and submission models", async () => {
    const detect = mockFetch({ models: ["codex", 1], category_hint: "posters" });
    globalThis.fetch = detect.fetchMock;
    expect(await social.detectTrendModels("https://studio.example.test/tasks/x")).toEqual({
      models: ["codex"],
      categoryHint: "posters",
    });
    expect(JSON.parse(String(detect.capture()?.body))).toEqual({ url: "https://studio.example.test/tasks/x" });

    const reorder = mockFetch({
      message: "ok",
      category_options: [
        { slug: "videos", label: "Videos", published: true },
        { slug: "apps", label: "Apps", published: false },
      ],
    });
    globalThis.fetch = reorder.fetchMock;
    expect(await social.reorderTrendCategories(["videos", "apps"])).toEqual({
      message: "ok",
      categoryOptions: [
        { slug: "videos", label: "Videos", published: true },
        { slug: "apps", label: "Apps", published: false },
      ],
    });
    expect(reorder.capture()?.url).toContain("/admin/gallery/categories/reorder");
    expect(JSON.parse(String(reorder.capture()?.body))).toEqual({ slugs: ["videos", "apps"] });

    const submit = mockFetch({ item: publicItem(), message: "Submitted" });
    globalThis.fetch = submit.fetchMock;
    await submitGeneration({ url: "u", title: "t", category: "apps", models: ["codex"] });
    expect(JSON.parse(String(submit.capture()?.body)).models).toEqual(["codex"]);
  });
});

describe("protected trend contract", () => {
  it("reads remixable from the server and never infers it", async () => {
    globalThis.fetch = mockFetch({
      items: [
        publicItem({ remixable: true }),
        publicItem({ id: "item-2", remixable: "yes" }),
        publicItem({ id: "item-3" }),
      ],
      total: 3,
    }).fetchMock;
    const { items } = await fetchPublished();
    expect(items.map((item) => item.remixable)).toEqual([true, false, false]);
  });

  it("parses the file list: names, sizes and kinds only, unknown kinds as plain files", async () => {
    const { capture, fetchMock } = mockFetch({
      files: [
        { path: "index.html", size: 31_000, mime: "text/html", kind: "html" },
        { path: "css/main.css", size: 38_000, mime: "text/css", kind: "style" },
        { path: "assets/hero.avif", size: 9_000, mime: null, kind: "hologram" },
        { path: "", size: 1, kind: "html" },
        { size: 1, kind: "html" },
      ],
      truncated: false,
      total_bytes: 78_000,
      entry_path: "index.html",
    });
    globalThis.fetch = fetchMock;
    const response = await fetchGalleryItemFiles("item 1", "public");
    expect(capture()?.url).toEndWith("/trends/item%201/files");
    expect(response).toEqual({
      files: [
        { path: "index.html", size: 31_000, mime: "text/html", kind: "html" },
        { path: "css/main.css", size: 38_000, mime: "text/css", kind: "style" },
        { path: "assets/hero.avif", size: 9_000, mime: null, kind: "other" },
      ],
      truncated: false,
      totalBytes: 78_000,
      entryPath: "index.html",
    });
  });

  it("tolerates a files response from an older server without totals or an entry page", async () => {
    globalThis.fetch = mockFetch({ files: [{ path: "a.png", size: 4 }], truncated: true }).fetchMock;
    const response = await fetchGalleryItemFiles("item-1", "owner");
    expect(response.files).toEqual([{ path: "a.png", size: 4, mime: null, kind: "other" }]);
    expect(response.truncated).toBe(true);
    expect(response.totalBytes).toBeNull();
    expect(response.entryPath).toBeNull();
  });

  it("requests a private preview link once and accepts only a gallery-preview path", async () => {
    const { capture, fetchMock } = mockFetch({
      url: "/artifacts/gallery-preview/abc.def_1/index.html",
      expires_at: "2026-10-19T10:10:00.000Z",
    });
    globalThis.fetch = fetchMock;
    const link = await createTrendPreviewLink("item-1");
    expect(capture()?.method).toBe("POST");
    expect(capture()?.url).toEndWith("/trends/item-1/preview-link");
    expect(link).toEqual({
      url: "/artifacts/gallery-preview/abc.def_1/index.html",
      expiresAt: Date.parse("2026-10-19T10:10:00.000Z"),
    });

    for (const url of [
      "/artifacts/gallery/item/bundles/d/content/index.html",
      "https://evil.example/artifacts/gallery-preview/t/index.html",
      "/artifacts/gallery-preview/t/../../state.json",
      "/artifacts/gallery-preview/t/%2E%2E%2Fstate.json",
      "/artifacts/gallery-preview/t/a%5C..%5Cstate.json",
    ]) {
      globalThis.fetch = mockFetch({ url, expires_at: "2026-10-19T10:10:00.000Z" }).fetchMock;
      await expect(createTrendPreviewLink("item-1")).rejects.toThrow("Invalid trend preview link");
    }
    globalThis.fetch = mockFetch({
      url: "/artifacts/gallery-preview/t/index.html",
      expires_at: 1_790_000_000,
    }).fetchMock;
    await expect(createTrendPreviewLink("item-1")).rejects.toThrow("Invalid trend preview link");
    globalThis.fetch = mockFetch({
      url: "/artifacts/gallery-preview/t/index.html",
      expires_at: "October 19, 2026 10:10",
    }).fetchMock;
    await expect(createTrendPreviewLink("item-1")).rejects.toThrow("Invalid trend preview link");
    globalThis.fetch = mockFetch({
      url: "/artifacts/gallery-preview/t/index.html",
      expires_at: "2026-02-31T10:10:00.000Z",
    }).fetchMock;
    await expect(createTrendPreviewLink("item-1")).rejects.toThrow("Invalid trend preview link");
    globalThis.fetch = mockFetch({
      url: "/artifacts/gallery-preview/v1..2/index.html",
      expires_at: "2026-10-19T10:10:00.000Z",
    }).fetchMock;
    expect((await createTrendPreviewLink("item-1")).url).toContain("v1..2");
  });
});
