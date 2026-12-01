import { afterEach, describe, expect, it, mock } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const realModuleUrl = `../profiles.ts?fresh=${Date.now()}-${Math.random()}`;
const { getUserProfile, getUserShowcase, reorderShowcase } = await import(realModuleUrl);

interface Captured {
  url: string;
  method: string;
  body: BodyInit | null;
}

function mockFetch(response: { ok: boolean; status?: number; json: unknown }): {
  captures: Captured[];
  fetchMock: typeof fetch;
} {
  const captures: Captured[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    captures.push({ url, method: init?.method ?? "GET", body: (init?.body ?? null) as BodyInit | null });
    return Promise.resolve({
      ok: response.ok,
      status: response.status ?? (response.ok ? 200 : 500),
      headers: { get: () => null } as unknown as Headers,
      json: () => Promise.resolve(response.json),
      text: () => Promise.resolve(JSON.stringify(response.json)),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

describe("profiles api", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("getUserProfile GETs the public profile and parses activity", async () => {
    const h = mockFetch({
      ok: true,
      json: {
        profile: {
          id: "u1",
          name: "Ada",
          avatar_url: "/api/users/u1/avatar",
          profile_public: true,
          is_owner: false,
          joined_at: "2026-01-01",
          total_agent_seconds: 18494,
          longest_run_seconds: 7200,
          activity: [{ date: "2026-05-01", seconds: 3, peak_agents: 2 }],
          favourite_this_week: { model: "claude-opus-5", provider: "claude", turns: 4 },
          total_tokens: 48_200_000,
        },
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserProfile("u1");

    expect(h.captures[0].method).toBe("GET");
    expect(h.captures[0].url).toMatch(/\/users\/u1\/profile$/);
    // snake_case wire → camelCase via request()
    expect(res.profile.totalAgentSeconds).toBe(18494);
    expect(res.profile.longestRunSeconds).toBe(7200);
    expect(res.profile.profilePublic).toBe(true);
    expect(res.profile.activity).toEqual([{ date: "2026-05-01", seconds: 3, peakAgents: 2 }]);
    expect(res.profile.favouriteThisWeek).toEqual({ model: "claude-opus-5", provider: "claude", turns: 4 });
    expect(res.profile.totalTokens).toBe(48_200_000);
  });

  it("getUserProfile reads a worker without peaks or favourites as none", async () => {
    const h = mockFetch({
      ok: true,
      json: {
        profile: {
          id: "u1",
          name: "Ada",
          avatar_url: null,
          profile_public: true,
          is_owner: true,
          joined_at: "2026-01-01",
          total_agent_seconds: 3,
          longest_run_seconds: 3,
          activity: [{ date: "2026-05-01", seconds: 3 }],
        },
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserProfile("u1");

    expect(res.profile.activity).toEqual([{ date: "2026-05-01", seconds: 3, peakAgents: 0 }]);
    expect(res.profile.favouriteThisWeek).toBeNull();
    // An older worker sends no token total: the stat hides.
    expect(res.profile.totalTokens).toBeNull();
  });

  it("getUserShowcase returns gallery items", async () => {
    const coverId = "44444444-4444-4444-8444-444444444444";
    const h = mockFetch({
      ok: true,
      json: {
        items: [
          {
            id: "g1",
            title: "Landing",
            category: "landing-page",
            thumbnail_url: "/t.jpg",
            access_type: "free",
            sort_order: 0,
            created_at: "2026-04-01",
            cover_video_url: `/api/artifacts/gallery-covers/${coverId}/cover.mp4`,
            cover_poster_url: `/api/artifacts/gallery-covers/${coverId}/poster.jpg`,
            cover_generation: 2,
          },
        ],
        is_owner: true,
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserShowcase("u1");
    expect(h.captures[0].url).toMatch(/\/users\/u1\/showcase$/);
    expect(res.items[0].title).toBe("Landing");
    expect(res.items[0]).toMatchObject({
      coverVideoUrl: `/api/artifacts/gallery-covers/${coverId}/cover.mp4`,
      coverPosterUrl: `/api/artifacts/gallery-covers/${coverId}/poster.jpg`,
      coverGeneration: 2,
    });
    expect(res.isOwner).toBe(true);
  });

  it("getUserShowcase keeps the card's social, model and description fields", async () => {
    const coverId = "44444444-4444-4444-8444-444444444444";
    const h = mockFetch({
      ok: true,
      json: {
        items: [
          {
            id: "g1",
            title: "Landing",
            category: "landing-page",
            thumbnail_url: null,
            access_type: "free",
            sort_order: 0,
            created_at: "2026-04-01",
            cover_video_url: `/api/artifacts/gallery-covers/${coverId}/cover.mp4`,
            cover_poster_url: `/api/artifacts/gallery-covers/${coverId}/poster.jpg`,
            cover_generation: 2,
            tags: ["saas"],
            metadata: { description: "A page." },
            like_count: 5,
            liked_by_me: false,
            copy_count: 1,
            models: ["codex"],
          },
        ],
        is_owner: false,
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserShowcase("u1");
    expect(res.items[0]).toMatchObject({
      tags: ["saas"],
      metadata: { description: "A page." },
      models: ["codex"],
    });
  });

  it("getUserShowcase admits an item-bound direct upload without cover fields", async () => {
    const itemId = "55555555-5555-4555-8555-555555555555";
    const mediaId = "44444444-4444-4444-8444-444444444444";
    const h = mockFetch({
      ok: true,
      json: {
        items: [
          {
            id: itemId,
            title: "Uploaded campaign",
            category: "emails",
            thumbnail_url: `/trends/${itemId}/uploads/${mediaId}.webp`,
            access_type: "free",
            sort_order: 0,
            created_at: "2026-04-01",
            cover_video_url: null,
            cover_poster_url: null,
            cover_generation: null,
            asset_url: `/api/trends/${itemId}/uploads/${mediaId}.webp`,
            asset_kind: "image",
          },
        ],
        is_owner: false,
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserShowcase("u1");

    expect(res.items[0]).toMatchObject({
      directMediaUrl: `/api/trends/${itemId}/uploads/${mediaId}.webp`,
      directMediaType: "image",
      coverVideoUrl: null,
    });
  });

  it("getUserShowcase admits an item whose only public media is its uploaded thumbnail, as the server does", async () => {
    const itemId = "8a15fbbb-3e6c-4ec5-958c-e760128f86ac";
    const h = mockFetch({
      ok: true,
      json: {
        items: [
          {
            id: itemId,
            title: "Fieldwork — Lifecycle Emails",
            category: "emails",
            thumbnail_url: `/trends/${itemId}/uploads/0e031160-0cec-4a38-9308-fb844d908bcc.webp`,
            motion_url: `/api/trends/${itemId}/uploads/3be2cbab-df59-40c3-8e74-89cd401e2cde.mp4`,
            access_type: "free",
            sort_order: 0,
            created_at: "2026-10-01",
            cover_video_url: null,
            cover_poster_url: null,
            cover_generation: null,
            asset_url: null,
            asset_kind: null,
          },
        ],
        is_owner: false,
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserShowcase("u1");

    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.thumbnailUrl).toBe(`/trends/${itemId}/uploads/0e031160-0cec-4a38-9308-fb844d908bcc.webp`);
  });

  it("still refuses an item whose only thumbnail is a remote image", async () => {
    for (const thumbnail of ["https://tracker.example/asset.webp", "/trends/not-a-uuid/uploads/x.webp"]) {
      globalThis.fetch = mockFetch({
        ok: true,
        json: {
          items: [
            {
              id: "8a15fbbb-3e6c-4ec5-958c-e760128f86ac",
              title: "Elsewhere",
              category: "emails",
              thumbnail_url: thumbnail,
              access_type: "free",
              sort_order: 0,
              created_at: "2026-10-01",
              cover_video_url: null,
              cover_poster_url: null,
              cover_generation: null,
              asset_url: null,
              asset_kind: null,
            },
          ],
          is_owner: false,
        },
      }).fetchMock;
      await expect(getUserShowcase("u1")).rejects.toThrow();
    }
  });

  it("keeps malformed direct media inert after the profile boundary", async () => {
    const h = mockFetch({
      ok: true,
      json: {
        items: [
          {
            id: "55555555-5555-4555-8555-555555555555",
            title: "Unsafe campaign",
            category: "emails",
            thumbnail_url: "https://tracker.example/asset.webp",
            access_type: "free",
            sort_order: 0,
            created_at: "2026-04-01",
            cover_video_url: null,
            cover_poster_url: null,
            cover_generation: null,
            asset_url: "https://tracker.example/asset.webp",
            asset_kind: "image",
          },
        ],
        is_owner: false,
      },
    });
    globalThis.fetch = h.fetchMock;

    const res = await getUserShowcase("u1");

    expect(res.items[0]?.directMediaUrl).toBeNull();
    expect(res.items[0]?.directMediaType).toBeNull();
    expect(res.items[0]?.thumbnailUrl).toBeNull();
  });

  it("reorderShowcase PATCHes the ordered ids", async () => {
    const h = mockFetch({ ok: true, json: { message: "Reorder complete" } });
    globalThis.fetch = h.fetchMock;

    await reorderShowcase("u1", ["g2", "g1"]);
    expect(h.captures[0].method).toBe("PATCH");
    expect(h.captures[0].url).toMatch(/\/users\/u1\/showcase\/reorder$/);
    expect(JSON.parse(String(h.captures[0].body))).toEqual({ items: [{ id: "g2" }, { id: "g1" }] });
  });

  it("throws on a schema mismatch (missing required field)", async () => {
    const h = mockFetch({ ok: true, json: { profile: { id: "u1" } } });
    globalThis.fetch = h.fetchMock;
    await expect(getUserProfile("u1")).rejects.toThrow();
  });
});
