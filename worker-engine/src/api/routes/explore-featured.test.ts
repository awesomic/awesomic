import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { buildExploreRouteEntries } from "../server-route-explore-entries.ts";
import { createExploreFeaturedHandlers, resolveExploreFeaturedItems } from "./explore-featured.ts";

const anonymous = { userId: "", userRole: "user" } as AuthContext;

describe("GET /explore/featured", () => {
  test("keeps curated order, drops invisible references, and returns the exact public card allowlist", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string, values: unknown[] = []) => {
        queries.push(sql);
        if (sql.includes("FROM explore_featured")) {
          return {
            rows: [
              { id: "1", item_type: "agent", item_ref: "retired-model", position: 0 },
              { id: "2", item_type: "agent", item_ref: "gpt-6.1-sol", position: 1 },
              { id: "3", item_type: "app_toolkit", item_ref: "linear", position: 2 },
            ],
          };
        }
        if (sql.includes("FROM app_catalog") && (values[0] as string[]).includes("linear")) {
          expect(sql).toContain("connectable = TRUE");
          expect(sql).toContain("= ANY($1::text[])");
          return {
            rows: [
              {
                toolkit: "linear",
                name: "Linear",
                description: "Plan product work",
                logo_url: "/apps/logos/linear",
              },
            ],
          };
        }
        return { rows: [] };
      },
    } as never;

    const response = await createExploreFeaturedHandlers(pool).list(
      new Request("http://local.test/explore/featured"),
      anonymous,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items.map((item) => item.ref)).toEqual(["gpt-6.1-sol", "linear"]);
    expect(Object.keys(body.items[0] ?? {}).sort()).toEqual(
      ["type", "ref", "title", "subtitle", "preview", "author", "author_private", "models", "href"].sort(),
    );
    expect(JSON.stringify(body)).not.toMatch(/email|submitted_by|account_label|owner_team_id|created_by/);
    expect(queries).toHaveLength(2);
  });

  test("rate-limits anonymous callers by the forwarded client address but not signed-in callers", async () => {
    const seen: string[] = [];
    const limiter: RateLimiter = {
      check: async (ip) => {
        seen.push(ip);
        return new Response("limited", { status: 429 });
      },
    };
    const pool = { query: async () => ({ rows: [] }) } as never;
    const handlers = createExploreFeaturedHandlers(pool, limiter);

    const limited = await handlers.list(
      new Request("http://local.test/explore/featured", { headers: { "x-forwarded-for": "203.0.113.4, 10.0.0.1" } }),
      anonymous,
    );
    expect(limited.status).toBe(429);
    expect(seen).toEqual(["203.0.113.4"]);

    const signedIn = await handlers.list(new Request("http://local.test/explore/featured"), {
      ...anonymous,
      userId: "22222222-2222-4222-8222-222222222222",
    });
    expect(signedIn.status).toBe(200);
    expect(seen).toEqual(["203.0.113.4"]);
  });

  test("an empty curated list answers with public fallback trends; a curated list never does", async () => {
    const fallbackCard = {
      type: "made" as const,
      ref: "33333333-3333-4333-8333-333333333333",
      title: "Orbit",
      subtitle: null,
      preview: { kind: "image" as const, url: "https://studio.example.com/api/trends/x.webp", poster: null },
      author: null,
      author_private: false,
      models: [],
      href: "https://studio.example.com/explore/p/33333333-3333-4333-8333-333333333333",
      category: "landing-page",
      category_label: "Landing pages",
    };
    let loads = 0;
    const fallback = {
      load: async () => {
        loads += 1;
        return [fallbackCard];
      },
    };
    const empty = { query: async () => ({ rows: [] }) } as never;
    const response = await createExploreFeaturedHandlers(empty, undefined, fallback).list(
      new Request("http://local.test/explore/featured"),
      anonymous,
    );
    expect(await response.json()).toEqual({ items: [fallbackCard], fallback: true });

    const curated = {
      query: async (sql: string) =>
        sql.includes("FROM explore_featured")
          ? { rows: [{ id: "1", item_type: "agent", item_ref: "gpt-6.1-sol", position: 0 }] }
          : { rows: [] },
    } as never;
    const curatedBody = (await (
      await createExploreFeaturedHandlers(curated, undefined, fallback).list(
        new Request("http://local.test/explore/featured"),
        anonymous,
      )
    ).json()) as Record<string, unknown>;
    expect(curatedBody.fallback).toBeUndefined();
    expect(loads).toBe(1);
  });

  test("drops a blocked creator's trends from curated and fallback Featured for the blocker only", async () => {
    const viewer = { ...anonymous, userId: "22222222-2222-4222-8222-222222222222" };
    const [kept, blocked] = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
    const made = (ref: string) => ({
      type: "made" as const,
      ref,
      title: ref,
      subtitle: null,
      preview: { kind: "none" as const, url: null, poster: null },
      author: null,
      author_private: false,
      models: [],
      href: `/explore/p/${ref}`,
      category: null,
      category_label: null,
    });
    const blockQueries: unknown[][] = [];
    const db = (curated: boolean) =>
      ({
        query: async (sql: string, values: unknown[] = []) => {
          if (sql.includes("FROM explore_featured")) {
            return {
              rows: curated
                ? [
                    { id: "1", item_type: "gallery_item", item_ref: kept, position: 0 },
                    { id: "2", item_type: "gallery_item", item_ref: blocked, position: 1 },
                    { id: "3", item_type: "agent", item_ref: "gpt-6.1-sol", position: 2 },
                  ]
                : [],
            };
          }
          if (sql.includes("viewer_block")) {
            blockQueries.push(values);
            expect(sql).toContain("viewer_block.blocked_id = gi.submitted_by");
            return { rows: values[1] === viewer.userId ? [{ id: blocked }] : [] };
          }
          if (sql.includes("FROM gallery_items gi")) {
            return { rows: [kept, blocked].map((id) => ({ id, title: id, submitted_by: null })) };
          }
          return { rows: [] };
        },
      }) as never;
    const fallback = { load: async () => [made(kept), made(blocked)] };
    const refs = async (pool: never, ctx: AuthContext) => {
      const response = await createExploreFeaturedHandlers(pool, undefined, fallback).list(
        new Request("http://local.test/explore/featured"),
        ctx,
      );
      return {
        refs: ((await response.json()) as { items: Array<{ ref: string }> }).items.map((item) => item.ref),
        cache: response.headers.get("Cache-Control"),
      };
    };

    expect(await refs(db(true), viewer)).toEqual({ refs: [kept, "gpt-6.1-sol"], cache: "private" });
    expect(await refs(db(false), viewer)).toEqual({ refs: [kept], cache: "private" });
    expect(blockQueries).toEqual([
      [[kept, blocked], viewer.userId],
      [[kept, blocked], viewer.userId],
    ]);
    // Nobody else's blocks apply: an anonymous viewer gets every card and no block lookup.
    expect(await refs(db(true), anonymous)).toEqual({ refs: [kept, blocked, "gpt-6.1-sol"], cache: null });
    expect(blockQueries).toHaveLength(2);
  });

  test("uses the canonical public Gallery predicate and projects no maker prompt", async () => {
    let query = "";
    const db = {
      query: async (sql: string) => {
        query = sql;
        return {
          rows: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              title: "Orbit",
              thumbnail_url: "/cover.webp",
              metadata: { description: "A launch page" },
              models: ["gpt-6.1-sol"],
              submitted_by: "44444444-4444-4444-8444-444444444444",
              submitted_by_name: "Maker",
              author_profile_public: true,
              author_disabled: false,
            },
          ],
        };
      },
    } as never;
    const resolved = await resolveExploreFeaturedItems(db, [
      { item_type: "gallery_item", item_ref: "33333333-3333-4333-8333-333333333333" },
    ]);
    const item = [...resolved.values()][0];

    expect(query).toContain("gi.is_published = TRUE");
    expect(query).toContain("gi.status = 'approved'");
    expect(query).not.toContain("gi.prompt");
    expect(item?.card).toMatchObject({
      type: "made",
      title: "Orbit",
      subtitle: "A launch page",
      author: { display_name: "Maker" },
    });
  });

  test("shows a featured skill's still or a prompt's clip with its poster, and none without a cover", async () => {
    const [still, clip, bare] = [
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
      "77777777-7777-4777-8777-777777777777",
    ];
    const stillUrl = `/skills/${still}/cover/88888888-8888-4888-8888-888888888888.webp`;
    const clipUrl = `/skills/${clip}/cover/99999999-9999-4999-8999-999999999999.mp4`;
    const posterUrl = `/skills/${clip}/cover/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp`;
    const row = (id: string, kind: string, cover_url: string | null, cover_poster_url: string | null) => ({
      id,
      slug: `s-${id.slice(0, 4)}`,
      name: id,
      description: null,
      kind,
      cover_url,
      cover_poster_url,
    });
    let query = "";
    const db = {
      query: async (sql: string) => {
        query = sql;
        return {
          rows: [
            row(still, "skill", stillUrl, null),
            row(clip, "prompt", clipUrl, posterUrl),
            row(bare, "skill", null, null),
          ],
        };
      },
    } as never;
    const resolved = await resolveExploreFeaturedItems(
      db,
      [still, clip, bare].map((item_ref) => ({ item_type: "skill" as const, item_ref })),
    );
    expect(query).toContain("s.cover_poster_url");
    expect([...resolved.values()].map(({ card }) => [card.type, card.preview])).toEqual([
      ["skill", { kind: "image", url: stillUrl, poster: null }],
      ["prompt", { kind: "video", url: clipUrl, poster: posterUrl }],
      ["skill", { kind: "none", url: null, poster: null }],
    ]);
  });
});

describe("Explore route entries", () => {
  test("mounts the public and admin contracts with their required access modes", () => {
    const noop = async () => new Response();
    const entries = buildExploreRouteEntries({
      exploreFeaturedList: noop,
      exploreAdminFeaturedList: noop,
      exploreAdminFeaturedReplace: noop,
    }).filter((entry) => !!entry);
    expect(entries.map(({ method, path, access }) => [method, path, access])).toEqual([
      ["GET", "/explore/featured", "optional-auth"],
    ]);
  });
});
