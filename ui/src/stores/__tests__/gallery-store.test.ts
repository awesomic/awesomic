import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useGalleryStore, TRENDS_PAGE_SIZE } = await import("../gallery-store");

const originalFetch = globalThis.fetch;

const flush = () => new Promise((r) => setTimeout(r, 0));
async function waitForCalls(get: () => number, n: number): Promise<void> {
  for (let i = 0; i < 100 && get() < n; i += 1) await flush();
}

function rawItem(id: string, createdAt: string) {
  return {
    id,
    title: `Item ${id}`,
    category: "web",
    thumbnail_url: null,
    access_type: "free",
    sort_order: 1,
    created_at: createdAt,
  };
}

/** Fetch stub that hands back a manually-resolvable response per call, so tests control resolution order. */
function deferredFetch(): {
  calls: string[];
  settle: (index: number, body: { items: unknown[]; total: number }) => void;
  fetchMock: typeof fetch;
} {
  const calls: string[] = [];
  const resolvers: ((r: unknown) => void)[] = [];
  const fn = mock((url: string) => {
    calls.push(url);
    return new Promise((resolve) => {
      resolvers.push(resolve);
    });
  }) as unknown as typeof fetch;
  return {
    calls,
    settle: (index, body) => resolvers[index]?.({ ok: true, status: 200, json: () => Promise.resolve(body) }),
    fetchMock: fn,
  };
}

/** One fetch stub whose response varies by the `offset` query param. */
function pagedFetch(pages: Record<number, { items: unknown[]; total: number }>): {
  calls: string[];
  fetchMock: typeof fetch;
} {
  const calls: string[] = [];
  const fn = mock((url: string) => {
    calls.push(url);
    const offset = Number(new URL(url, "http://x").searchParams.get("offset")) || 0;
    const page = pages[offset] ?? { items: [], total: 0 };
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(page),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { calls, fetchMock: fn };
}

beforeEach(() => {
  useGalleryStore.setState({
    items: [],
    loading: false,
    loadingMore: false,
    error: null,
    total: 0,
    publishedOffset: 0,
    hasMorePublished: false,
    publishedQuery: null,
    publishedRequestId: 0,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("gallery-store public pagination", () => {
  it("fetchPublished replaces items and records total", async () => {
    const h = pagedFetch({ 0: { items: [rawItem("a", "2026-01-03T00:00:00Z")], total: 3 } });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished({ sort: "newest", limit: TRENDS_PAGE_SIZE });

    const s = useGalleryStore.getState();
    expect(s.items.map((i) => i.id)).toEqual(["a"]);
    expect(s.total).toBe(3);
    expect(s.hasMorePublished).toBe(true);
    expect(h.calls[0]).toContain(`limit=${TRENDS_PAGE_SIZE}`);
    expect(h.calls[0]).toContain("offset=0");
  });

  it("omits limit for single-fetch consumers (embed / template discovery) so they keep the server default", async () => {
    const h = pagedFetch({ 0: { items: [rawItem("a", "2026-01-03T00:00:00Z")], total: 3 } });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished(); // bare call, as TrendsIframePage / NewTaskTemplatesSection do

    expect(h.calls[0]).not.toContain("limit=");
  });

  it("loadMorePublished appends the next page at offset = items.length", async () => {
    const h = pagedFetch({
      0: { items: [rawItem("a", "2026-01-03T00:00:00Z")], total: 2 },
      1: { items: [rawItem("b", "2026-01-02T00:00:00Z")], total: 2 },
    });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished();
    await useGalleryStore.getState().loadMorePublished();

    const s = useGalleryStore.getState();
    expect(s.items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(s.hasMorePublished).toBe(false); // exhausted
    expect(h.calls[1]).toContain("offset=1");
  });

  it("does not stall when a shifted page returns only duplicates (offset advances by response length)", async () => {
    const h = pagedFetch({
      0: { items: [rawItem("a", "2026-01-03T00:00:00Z"), rawItem("b", "2026-01-02T00:00:00Z")], total: 3 },
      // A concurrent insert shifts the window: offset 2 re-serves an already-loaded row.
      2: { items: [rawItem("b", "2026-01-02T00:00:00Z")], total: 3 },
    });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished();
    await useGalleryStore.getState().loadMorePublished(); // offset 2 → all-duplicate page

    const s = useGalleryStore.getState();
    expect(s.items.map((i) => i.id)).toEqual(["a", "b"]); // no duplicate appended
    expect(s.publishedOffset).toBe(3); // advanced past the duplicate, not stuck at 2
    expect(s.hasMorePublished).toBe(false); // reached total → stop instead of looping the same offset
  });

  it("dedups a row that repeats across pages when the offset window shifts", async () => {
    const h = pagedFetch({
      0: { items: [rawItem("a", "2026-01-03T00:00:00Z")], total: 3 },
      1: { items: [rawItem("a", "2026-01-03T00:00:00Z"), rawItem("b", "2026-01-01T00:00:00Z")], total: 3 },
    });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished();
    await useGalleryStore.getState().loadMorePublished();

    expect(useGalleryStore.getState().items.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("loadMorePublished is a no-op once all items are loaded", async () => {
    const h = pagedFetch({ 0: { items: [rawItem("a", "2026-01-03T00:00:00Z")], total: 1 } });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished();
    await useGalleryStore.getState().loadMorePublished();

    expect(h.calls.length).toBe(1); // no second request
  });

  it("a stale first-page response cannot overwrite a newer sort selection", async () => {
    const h = deferredFetch();
    globalThis.fetch = h.fetchMock;

    const pOld = useGalleryStore.getState().fetchPublished({ sort: "newest" }); // request 0
    const pNew = useGalleryStore.getState().fetchPublished({ sort: "oldest" }); // request 1 (supersedes)
    await waitForCalls(() => h.calls.length, 2);

    // Newer request resolves first, then the stale older one arrives late.
    h.settle(1, { items: [rawItem("oldest-1", "2026-01-01T00:00:00Z")], total: 5 });
    await pNew;
    h.settle(0, { items: [rawItem("newest-1", "2026-01-09T00:00:00Z")], total: 9 });
    await pOld;

    const s = useGalleryStore.getState();
    expect(s.items.map((i) => i.id)).toEqual(["oldest-1"]); // stale newest response dropped
    expect(s.total).toBe(5);
    expect(s.publishedQuery?.sort).toBe("oldest");
  });

  it("a stale loadMore response is not appended after the sort changed", async () => {
    const h = deferredFetch();
    globalThis.fetch = h.fetchMock;

    const pFirst = useGalleryStore.getState().fetchPublished({ sort: "newest" }); // req 0
    await waitForCalls(() => h.calls.length, 1);
    h.settle(0, { items: [rawItem("n1", "2026-01-09T00:00:00Z")], total: 2 });
    await pFirst; // items=[n1], total=2 → hasMore

    const pMore = useGalleryStore.getState().loadMorePublished(); // req 1 (offset 1), captures current id
    const pSort = useGalleryStore.getState().fetchPublished({ sort: "oldest" }); // req 2 (supersedes)
    await waitForCalls(() => h.calls.length, 3);
    h.settle(2, { items: [rawItem("o1", "2026-01-01T00:00:00Z")], total: 3 });
    await pSort; // items=[o1]
    h.settle(1, { items: [rawItem("n2", "2026-01-08T00:00:00Z")], total: 2 }); // stale page 2 of newest
    await pMore;

    expect(useGalleryStore.getState().items.map((i) => i.id)).toEqual(["o1"]); // stale append dropped
  });

  it("infinite scroll keeps paging the same search and tag", async () => {
    const h = pagedFetch({
      0: { items: [rawItem("a", "2026-01-03T00:00:00Z")], total: 2 },
      1: { items: [rawItem("b", "2026-01-02T00:00:00Z")], total: 2 },
    });
    globalThis.fetch = h.fetchMock;

    await useGalleryStore.getState().fetchPublished({ q: "hero", tag: "saas", limit: 1 });
    await useGalleryStore.getState().loadMorePublished();

    expect(useGalleryStore.getState().items.map((i) => i.id)).toEqual(["a", "b"]);
    for (const call of h.calls) {
      const params = new URL(call, "http://x").searchParams;
      expect(params.get("q")).toBe("hero");
      expect(params.get("tag")).toBe("saas");
    }
    expect(new URL(h.calls[1] ?? "", "http://x").searchParams.get("offset")).toBe("1");
  });
});

/** Fetch stub with one manually-resolvable response per call and any JSON body (or a failure). */
function deferredJsonFetch(): {
  calls: { url: string; method: string; body: unknown }[];
  settle: (index: number, body: unknown, status?: number) => void;
  fetchMock: typeof fetch;
} {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const resolvers: ((r: unknown) => void)[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Promise((resolve) => {
      resolvers.push(resolve);
    });
  }) as unknown as typeof fetch;
  return {
    calls,
    settle: (index, body, status = 200) =>
      resolvers[index]?.({
        ok: status < 400,
        status,
        statusText: status < 400 ? "OK" : "Server Error",
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      }),
    fetchMock: fn,
  };
}

function rawSection(slug: string, ids: string[]) {
  return {
    slug,
    label: slug.toUpperCase(),
    total: ids.length,
    items: ids.map((id) => rawItem(id, "2026-01-01T00:00:00Z")),
  };
}

const sectionSlugs = () => useGalleryStore.getState().sections?.map((section) => section.slug) ?? null;
const cachedSection = (slug: string) => ({ slug, label: slug, total: 1, items: [] });

describe("gallery-store category sections", () => {
  beforeEach(() => {
    useGalleryStore.setState({
      sections: null,
      sectionsViewerId: null,
      sectionsError: null,
      sectionsRequestId: 0,
    });
  });

  it("loads the blocks with the per-block size", async () => {
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const load = useGalleryStore.getState().fetchSections(null);
    await waitForCalls(() => h.calls.length, 1);
    expect(h.calls[0]?.url).toContain("/trends/sections?per=6");
    h.settle(0, { sections: [rawSection("apps", ["a"])] });
    await load;
    expect(sectionSlugs()).toEqual(["apps"]);
    expect(useGalleryStore.getState().sections?.[0]?.items[0]?.id).toBe("a");
  });

  it("keeps cached blocks on screen while a revisit refreshes them", async () => {
    useGalleryStore.setState({ sections: [cachedSection("apps")], sectionsViewerId: "u1" });
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const refresh = useGalleryStore.getState().fetchSections("u1");
    await waitForCalls(() => h.calls.length, 1);
    expect(sectionSlugs()).toEqual(["apps"]);
    h.settle(0, { sections: [rawSection("posters", ["p"]), rawSection("apps", ["a"])] });
    await refresh;
    expect(sectionSlugs()).toEqual(["posters", "apps"]);
  });

  it("a failed background refresh keeps the cached blocks and shows no error", async () => {
    useGalleryStore.setState({ sections: [cachedSection("apps")], sectionsViewerId: null });
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const refresh = useGalleryStore.getState().fetchSections(null);
    await waitForCalls(() => h.calls.length, 1);
    h.settle(0, { error: "boom" }, 400);
    await refresh;
    expect(sectionSlugs()).toEqual(["apps"]);
    expect(useGalleryStore.getState().sectionsError).toBeNull();
  });

  it("a failed first load reports the error", async () => {
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const load = useGalleryStore.getState().fetchSections(null);
    await waitForCalls(() => h.calls.length, 1);
    h.settle(0, { error: "boom" }, 400);
    await load;
    expect(useGalleryStore.getState().sections).toBeNull();
    expect(useGalleryStore.getState().sectionsError).not.toBeNull();
  });

  it("never shows another viewer's cached blocks (they carry that viewer's likes)", async () => {
    useGalleryStore.setState({ sections: [cachedSection("apps")], sectionsViewerId: "u1" });
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const load = useGalleryStore.getState().fetchSections("u2");
    await waitForCalls(() => h.calls.length, 1);
    expect(useGalleryStore.getState().sections).toBeNull();
    h.settle(0, { sections: [rawSection("apps", ["a"])] });
    await load;
    expect(useGalleryStore.getState().sectionsViewerId).toBe("u2");
  });
});

describe("gallery-store liked list", () => {
  beforeEach(() => {
    useGalleryStore.setState({
      liked: null,
      likedViewerId: null,
      likedError: null,
      likedRequestId: 0,
      likedLoadingMore: false,
    });
  });

  it("loads the viewer's first page and pages on from its length", async () => {
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const load = useGalleryStore.getState().fetchLiked("u1");
    await waitForCalls(() => h.calls.length, 1);
    expect(h.calls[0]?.url).toContain(`/me/liked-trends?offset=0&limit=${TRENDS_PAGE_SIZE}`);
    h.settle(0, { items: [rawItem("a", "2026-01-01T00:00:00Z")], total: 2 });
    await load;

    const more = useGalleryStore.getState().loadMoreLiked();
    await waitForCalls(() => h.calls.length, 2);
    expect(h.calls[1]?.url).toContain("offset=1");
    h.settle(1, { items: [rawItem("b", "2026-01-01T00:00:00Z")], total: 2 });
    await more;
    expect(useGalleryStore.getState().liked?.items.map((item) => item.id)).toEqual(["a", "b"]);
    await useGalleryStore.getState().loadMoreLiked();
    expect(h.calls).toHaveLength(2);
  });

  it("never shows a previous viewer's liked list", async () => {
    useGalleryStore.setState({ liked: { items: [], total: 0 }, likedViewerId: "u1" });
    const h = deferredJsonFetch();
    globalThis.fetch = h.fetchMock;
    const load = useGalleryStore.getState().fetchLiked("u2");
    await waitForCalls(() => h.calls.length, 1);
    expect(useGalleryStore.getState().liked).toBeNull();
    h.settle(0, { items: [], total: 0 });
    await load;
    expect(useGalleryStore.getState().likedViewerId).toBe("u2");
  });
});

describe("gallery-store like state", () => {
  const card = (id: string, likedByMe = false) => ({
    id,
    title: `Item ${id}`,
    category: "apps",
    thumbnailUrl: null,
    accessType: "free" as const,
    sortOrder: 0,
    createdAt: "2026-01-01T00:00:00Z",
    likedByMe,
  });
  const likeOf = (list: { id: string; likedByMe?: boolean }[] | undefined, id: string) =>
    list?.find((item) => item.id === id);

  beforeEach(() => {
    useGalleryStore.setState({
      items: [card("a"), card("b")],
      sections: [{ slug: "apps", label: "Apps", total: 2, items: [card("a"), card("b")] }],
      liked: { items: [card("b", true)], total: 1 },
    });
  });

  it("a like lands in the list, the category blocks and the top of the Liked list", () => {
    useGalleryStore.getState().applyTrendLike("a", { liked: true });
    const state = useGalleryStore.getState();
    expect(likeOf(state.items, "a")).toMatchObject({ likedByMe: true });
    expect(likeOf(state.sections?.[0]?.items, "a")).toMatchObject({ likedByMe: true });
    expect(state.liked?.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(state.liked?.total).toBe(2);
    expect(likeOf(state.liked?.items, "a")).toMatchObject({ likedByMe: true });
  });

  it("an unlike updates every list and drops the card from Liked", () => {
    useGalleryStore.getState().applyTrendLike("b", { liked: false });
    const state = useGalleryStore.getState();
    expect(likeOf(state.items, "b")).toMatchObject({ likedByMe: false });
    expect(likeOf(state.sections?.[0]?.items, "b")).toMatchObject({ likedByMe: false });
    expect(state.liked).toEqual({ items: [], total: 0 });
  });

  it("a like on a card no list knows leaves the Liked list for its next refresh", () => {
    useGalleryStore.getState().applyTrendLike("elsewhere", { liked: true });
    expect(useGalleryStore.getState().liked?.items.map((item) => item.id)).toEqual(["b"]);
    expect(useGalleryStore.getState().liked?.total).toBe(1);
  });
});
