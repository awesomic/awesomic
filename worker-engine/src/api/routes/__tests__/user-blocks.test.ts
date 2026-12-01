import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createServer } from "../../server.ts";
import { createGalleryHandlers } from "../gallery.ts";
import { createGalleryLikeHandlers } from "../gallery-likes.ts";
import { createGallerySectionHandlers } from "../gallery-sections.ts";
import { BLOCK_REPORT_NOTE, createUserBlockHandlers, parseUserBlockInput } from "../user-blocks.ts";
import { createUserProfileHandlers } from "../user-profiles.ts";

const TARGET = "7b0e8f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
const VIEWER = "aaaaaaaa-1111-4222-8333-444444444444";
const CREATOR = "bbbbbbbb-1111-4222-8333-444444444444";

function ctx(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: VIEWER,
    sessionToken: "session",
    email: "viewer@example.test",
    name: "Viewer",
    userRole: "user",
    teamId: null,
    teamName: null,
    teamRole: null,
    ...overrides,
  };
}

interface Call {
  sql: string;
  params?: unknown[];
}

/** A pool that answers each query from the first matching rule. */
function fakePool(rules: Array<[RegExp, unknown[], number?]> = []) {
  const calls: Call[] = [];
  return {
    calls,
    pool: {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        const rule = rules.find(([pattern]) => pattern.test(sql));
        const rows = rule ? rule[1] : [];
        return { rows, rowCount: rule?.[2] ?? rows.length };
      },
    } as never,
  };
}

function post(body: unknown): Request {
  return new Request("http://test/user-blocks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The viewer value bound to the block predicate in one query, or undefined when the query has none. */
function blockViewer(call: Call): unknown {
  const match = call.sql.match(/viewer_block\.blocker_id = \$(\d+)::uuid/);
  return match ? call.params?.[Number(match[1]) - 1] : undefined;
}

describe("parseUserBlockInput", () => {
  test("accepts public work only and rejects unknown fields", () => {
    expect(parseUserBlockInput({ target_type: "gallery_item", target_id: TARGET.toUpperCase() })).toEqual({
      targetType: "gallery_item",
      targetId: TARGET,
    });
    expect(() => parseUserBlockInput({ target_type: "agent_message", target_id: TARGET })).toThrow("target_type");
    expect(() => parseUserBlockInput({ target_type: "agent_preview", target_id: TARGET })).toThrow("target_type");
    expect(() => parseUserBlockInput({ target_type: "user_profile", target_id: "nope" })).toThrow("target_id");
    expect(() => parseUserBlockInput({ target_type: "user_profile", target_id: TARGET, blocked_id: TARGET })).toThrow(
      "Unknown field",
    );
  });
});

describe("POST /user-blocks", () => {
  test("blocks the creator resolved from the public target, never from the request", async () => {
    const { pool, calls } = fakePool([
      [/FROM gallery_items/, [{ owner_id: CREATOR }]],
      [/INSERT INTO user_blocks/, [{ blocked: 1 }]],
    ]);
    const res = await createUserBlockHandlers(pool).create(
      post({ target_type: "gallery_item", target_id: TARGET }),
      ctx(),
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ blocked: true });
    expect(calls[0]?.sql).toContain("gi.is_published = TRUE AND gi.status = 'approved'");
    expect(calls[1]?.params).toEqual([VIEWER, CREATOR, "gallery_item", TARGET, BLOCK_REPORT_NOTE]);
  });

  test("a block files an open report for the admin review queue in the same statement", async () => {
    const { pool, calls } = fakePool([
      [/FROM users/, [{ owner_id: CREATOR }]],
      [/INSERT INTO user_blocks/, [{ blocked: 1 }]],
    ]);
    await createUserBlockHandlers(pool).create(post({ target_type: "user_profile", target_id: TARGET }), ctx());
    const write = calls.find((call) => call.sql.includes("INSERT INTO user_blocks"));
    expect(write?.sql).toContain("INSERT INTO content_reports");
    expect(write?.sql).toContain("ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open' DO NOTHING");
    // The report reads from the new block's row, so re-blocking after a closed report files nothing.
    expect(write?.sql).toContain("SELECT $1, $3, $4, $2, 'other', $5 FROM blocked");
    expect(write?.params).toEqual([VIEWER, CREATOR, "user_profile", TARGET, BLOCK_REPORT_NOTE]);
  });

  test("a repeat block is an idempotent 200", async () => {
    const { pool } = fakePool([
      [/FROM users/, [{ owner_id: CREATOR }]],
      [/INSERT INTO user_blocks/, [{ blocked: 0 }]],
    ]);
    const res = await createUserBlockHandlers(pool).create(
      post({ target_type: "user_profile", target_id: TARGET }),
      ctx(),
    );
    expect(res.status).toBe(200);
  });

  test("refuses a self-block and an item with no creator", async () => {
    const own = fakePool([[/FROM users/, [{ owner_id: VIEWER }]]]);
    await expect(
      createUserBlockHandlers(own.pool).create(post({ target_type: "user_profile", target_id: VIEWER }), ctx()),
    ).rejects.toThrow("You can't block yourself");
    expect(own.calls.some((call) => call.sql.includes("INSERT"))).toBe(false);

    const awesomic = fakePool([[/FROM gallery_items/, [{ owner_id: null }]]]);
    await expect(
      createUserBlockHandlers(awesomic.pool).create(post({ target_type: "gallery_item", target_id: TARGET }), ctx()),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("GET and DELETE /user-blocks", () => {
  test("lists only the viewer's blocks and keeps private profiles nameless", async () => {
    const row = { user_id: CREATOR, name: null, created_at: "2026-10-14T00:00:00Z" };
    const { pool, calls } = fakePool([[/FROM user_blocks ub/, [row]]]);
    const res = await createUserBlockHandlers(pool).list(new Request("http://test/user-blocks"), ctx());
    expect(await res.json()).toEqual({ blocks: [row] });
    expect(calls[0]?.params?.[0]).toBe(VIEWER);
    expect(calls[0]?.sql).toContain("CASE WHEN u.profile_public = TRUE AND u.disabled = FALSE THEN u.name END");
  });

  test("unblocks only the viewer's own block", async () => {
    const { pool, calls } = fakePool();
    const res = await createUserBlockHandlers(pool).remove(new Request("http://test/user-blocks/x"), ctx(), CREATOR);
    expect(await res.json()).toEqual({ blocked: false });
    expect(calls[0]?.sql).toContain("WHERE blocker_id = $1 AND blocked_id = $2");
    expect(calls[0]?.params).toEqual([VIEWER, CREATOR]);
  });
});

describe("blocked creators are filtered for the viewer who blocked them", () => {
  test("Trends list, its total, detail, sections, similar and liked list bind the viewer", async () => {
    const { pool, calls } = fakePool([
      [/SELECT gi\.category, gi\.tags/, [{ category: "web", tags: [] }]],
      [/COUNT\(\*\)::integer AS total/, [{ total: 0 }]],
      [/gi\.id = \$1/, [{ id: TARGET }]],
    ]);
    const gallery = createGalleryHandlers(pool, null, "/tmp/unused-gallery-publish-root");
    const sections = createGallerySectionHandlers(pool);
    const likes = createGalleryLikeHandlers(pool);
    await gallery.handleListPublished(new Request("http://test/trends?category=web"), ctx());
    await gallery.handleGetPublished(new Request(`http://test/trends/${TARGET}`), TARGET, ctx()).catch(() => null);
    await sections.handleListSections(new Request("http://test/trends/sections"), ctx());
    await sections.handleListSimilar(new Request(`http://test/trends/${TARGET}/similar`), ctx(), TARGET);
    await likes.handleListLikedTrends(new Request("http://test/me/liked-trends"), ctx());

    const gated = calls.filter((call) => call.sql.includes("viewer_block"));
    // list + total, detail, section totals + section items, similar source + similar, liked + liked total
    expect(gated.length).toBe(9);
    for (const call of gated) expect(blockViewer(call)).toBe(VIEWER);
  });

  test("an anonymous Trends read binds NULL, which matches no block", async () => {
    const { pool, calls } = fakePool([[/COUNT\(\*\)::integer AS total/, [{ total: 0 }]]]);
    await createGalleryHandlers(pool, null, "/tmp/unused-gallery-publish-root").handleListPublished(
      new Request("http://test/trends"),
      undefined,
    );
    const gated = calls.filter((call) => call.sql.includes("viewer_block"));
    expect(gated.length).toBe(2);
    for (const call of gated) expect(blockViewer(call)).toBeNull();
  });

  test("similar trends for a blocked creator's trend are a 404 for the blocker", async () => {
    // No source row comes back: the trend's creator is blocked by this viewer.
    const { pool, calls } = fakePool();
    const sections = createGallerySectionHandlers(pool);
    await expect(
      sections.handleListSimilar(new Request(`http://test/trends/${TARGET}/similar`), ctx(), TARGET),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(calls).toHaveLength(1);
    expect(blockViewer(calls[0] as Call)).toBe(VIEWER);
  });

  test("liking a blocked creator's trend is a 404 and counts bind the viewer", async () => {
    // No visible row comes back: the trend's creator is blocked by this viewer.
    const { pool, calls } = fakePool([[/COUNT\(gl\.user_id\)/, [{ like_count: 0 }]]]);
    const likes = createGalleryLikeHandlers(pool);
    await expect(likes.handleLikeItem(new Request("http://test"), ctx(), TARGET)).rejects.toMatchObject({
      statusCode: 404,
    });
    const unliked = await likes.handleUnlikeItem(new Request("http://test"), ctx(), TARGET);
    expect(await unliked.json()).toEqual({ liked: false, like_count: 0 });

    const insert = calls.find((call) => call.sql.includes("INSERT INTO gallery_likes"));
    const visible = calls.find((call) => call.sql.startsWith("SELECT 1 FROM gallery_items"));
    const count = calls.find((call) => call.sql.includes("COUNT(gl.user_id)"));
    for (const call of [insert, visible, count]) expect(blockViewer(call as Call)).toBe(VIEWER);
  });

  test("a blocked creator's profile and showcase are a 404 for the blocker", async () => {
    const { pool, calls } = fakePool();
    const profiles = createUserProfileHandlers(pool);
    await expect(profiles.handleGetProfile(new Request("http://test"), ctx(), CREATOR)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(profiles.handleGetShowcase(new Request("http://test"), ctx(), CREATOR)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(blockViewer(call)).toBe(VIEWER);
    await profiles.handleGetProfile(new Request("http://test"), ctx({ userId: "" }), CREATOR).catch(() => null);
    expect(blockViewer(calls[2] as Call)).toBeNull();
  });
});

describe("user block routes are mounted", () => {
  test("each route answers 401 without a session instead of 404", async () => {
    const client = { query: async () => ({ rows: [] }), release: () => {} };
    const server = createServer({
      pool: { query: async () => ({ rows: [] }), connect: async () => client },
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);
    try {
      const requests = [
        post({}),
        new Request("http://test/user-blocks"),
        new Request(`http://test/user-blocks/${CREATOR}`, { method: "DELETE" }),
      ];
      for (const req of requests) {
        expect({ method: req.method, status: (await server.server.fetch(req)).status }).toEqual({
          method: req.method,
          status: 401,
        });
      }
    } finally {
      server.stop();
    }
  });
});
