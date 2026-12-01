/**
 * Route tests for the public user-profile handlers.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { isDbReachable } from "../../../__tests__/setup.ts";
import { createUserProfileHandlers } from "../user-profiles.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const VISITOR = "33333333-3333-4333-8333-333333333333";

interface FakeHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function ctx(userId: string): AuthContext {
  return {
    userId,
    email: userId ? "u@example.com" : "",
    name: "u",
    userRole: "user",
    sessionToken: userId ? "token" : "",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}
const ANON = ctx("");

function makePool(handlers: FakeHandler[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const run = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    for (const h of handlers) {
      if (h.match(sql)) return { rows: typeof h.rows === "function" ? h.rows(params) : h.rows };
    }
    return { rows: [] };
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} }),
  } as unknown as PgPool;
  return { pool, calls };
}

const publicUser = (id = OWNER) => ({
  match: (s: string) => s.includes("FROM users WHERE id = $1 AND disabled = FALSE"),
  rows: [{ id, name: "Ada", avatar_url: "/api/users/x/avatar", profile_public: true, created_at: "2026-01-01" }],
});
const privateUser = (id = OWNER) => ({
  match: (s: string) => s.includes("FROM users WHERE id = $1 AND disabled = FALSE"),
  rows: [{ id, name: "Ada", avatar_url: null, profile_public: false, created_at: "2026-01-01" }],
});
const dayStart = (n: number) => Math.floor(Date.now() / 86_400_000 - n) * 86_400_000;
const daysAgo = (n: number) => new Date(dayStart(n)).toISOString().slice(0, 10);
const AGENT_TIME = {
  match: (s: string) => s.includes("FROM agent_messages") || s.includes("JOIN agent_messages"),
  rows: [
    // Day -2: one 10-minute run. Day -1: a 2-hour run and a 90-second run inside it.
    { started_ms: dayStart(2) + 3_600_000, ended_ms: dayStart(2) + 4_200_000, model: null, provider: null },
    { started_ms: dayStart(1) + 3_600_000, ended_ms: dayStart(1) + 10_800_000, model: null, provider: null },
    { started_ms: dayStart(1) + 4_000_000, ended_ms: dayStart(1) + 4_090_000, model: null, provider: null },
  ],
};

describe("handleGetProfile", () => {
  test("returns agent time totals and the yearly grid, and never leaks email/role", async () => {
    const { pool } = makePool([publicUser(), AGENT_TIME]);
    const res = await createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ANON, OWNER);
    const body = (await res.json()) as { profile: Record<string, unknown> };
    expect(body.profile.id).toBe(OWNER);
    expect(body.profile.totalAgentSeconds).toBe(7_890);
    expect(body.profile.longestRunSeconds).toBe(7_200);
    // The 2-hour run started yesterday (UTC).
    expect(body.profile.longest_run_date).toBe(daysAgo(1));
    expect(body.profile.activity).toEqual([
      { date: daysAgo(2), seconds: 600, peak_agents: 1 },
      { date: daysAgo(1), seconds: 7_290, peak_agents: 2 },
    ]);
    expect(body.profile.favourite_this_week).toBeNull();
    expect(body.profile.isOwner).toBe(false);
    // privacy: no internal fields
    expect(body.profile).not.toHaveProperty("email");
    expect(body.profile).not.toHaveProperty("role");
    expect(body.profile).not.toHaveProperty("teamId");
  });

  test("404s a malformed (non-UUID) id without touching the DB", async () => {
    const { pool, calls } = makePool([publicUser()]);
    await expect(
      createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ANON, "not-a-uuid"),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(calls).toHaveLength(0);
  });

  test("404s a private profile for a visitor (indistinguishable from absent)", async () => {
    const { pool } = makePool([privateUser(), AGENT_TIME]);
    await expect(
      createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ctx(VISITOR), OWNER),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("owner CAN view their own private profile (isOwner true)", async () => {
    const { pool } = makePool([privateUser(), AGENT_TIME]);
    const res = await createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ctx(OWNER), OWNER);
    const body = (await res.json()) as { profile: Record<string, unknown> };
    expect(body.profile.isOwner).toBe(true);
    expect(body.profile.profilePublic).toBe(false);
  });

  test("the owner gets their year's token and output-token totals; a visitor never does, and they are never read for them", async () => {
    const tokens = { match: (s: string) => s.includes("FROM usage_records"), rows: [{ total_tokens: 48_200_000 }] };
    // The output share is credited like agent time: through the chat's creator and the turn's session.
    const outputTokens = {
      match: (s: string) => s.includes("JOIN usage_records ur ON ur.session_id = s.id"),
      rows: [{ output_tokens: 1_350_000 }],
    };
    const owner = makePool([publicUser(), AGENT_TIME, tokens, outputTokens]);
    const ownRes = await createUserProfileHandlers(owner.pool).handleGetProfile(
      new Request("http://x"),
      ctx(OWNER),
      OWNER,
    );
    const own = (await ownRes.json()) as { profile: Record<string, unknown> };
    expect(own.profile.total_tokens).toBe(48_200_000);
    expect(own.profile.output_tokens).toBe(1_350_000);
    expect(owner.calls.find((c) => c.sql.includes("FROM usage_records"))?.params).toEqual([OWNER]);
    const outputCall = owner.calls.find((c) => c.sql.includes("JOIN usage_records"));
    expect(outputCall?.sql).toContain("WHERE t.created_by = $1");
    expect(outputCall?.params).toEqual([OWNER]);

    const visitor = makePool([publicUser(), AGENT_TIME, tokens, outputTokens]);
    const visitRes = await createUserProfileHandlers(visitor.pool).handleGetProfile(
      new Request("http://x"),
      ctx(VISITOR),
      OWNER,
    );
    const visit = (await visitRes.json()) as { profile: Record<string, unknown> };
    expect(visit.profile.total_tokens).toBeNull();
    expect(visit.profile.output_tokens).toBeNull();
    expect(visitor.calls.some((c) => c.sql.includes("usage_records"))).toBe(false);
  });

  test("404s when the user row is missing", async () => {
    const { pool } = makePool([{ match: (s) => s.includes("FROM users WHERE id = $1"), rows: [] }]);
    await expect(
      createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ANON, OWNER),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("handleGetShowcase", () => {
  const COVER_ID = "44444444-4444-4444-8444-444444444444";
  const SHOWCASE = {
    match: (s: string) => s.includes("FROM gallery_items gi"),
    rows: [
      {
        id: "g1",
        title: "Landing",
        category: "landing-page",
        thumbnail_url: "/t.jpg",
        access_type: "free",
        status: "approved",
        is_published: true,
        run_id: "r1",
        submitted_url: null,
        prompt: "p",
        submitted_by: OWNER,
        showcase_sort_order: 0,
        created_at: "2026-04-01",
        active_cover_render_id: COVER_ID,
        active_cover_render_status: "ready",
        active_cover_generation: 2,
      },
    ],
  };

  test("returns the user's published items in camelCase (no email)", async () => {
    const { pool, calls } = makePool([publicUser(), SHOWCASE]);
    const res = await createUserProfileHandlers(pool).handleGetShowcase(new Request("http://x"), ANON, OWNER);
    const body = (await res.json()) as { items: Record<string, unknown>[]; isOwner: boolean };
    expect(body.items[0]?.title).toBe("Landing");
    expect(body.items[0]?.thumbnailUrl).toBe("/t.jpg");
    expect(body.items[0]).toMatchObject({
      cover_video_url: `/api/artifacts/gallery-covers/${COVER_ID}/cover.mp4`,
      cover_poster_url: `/api/artifacts/gallery-covers/${COVER_ID}/poster.jpg`,
      cover_generation: 2,
    });
    expect(body.items[0]).not.toHaveProperty("submittedByEmail");
    expect(body.isOwner).toBe(false);
    const showcaseQuery = calls.find((call) => call.sql.includes("FROM gallery_items gi"))?.sql ?? "";
    expect(showcaseQuery).toContain("LEFT JOIN gallery_cover_renders active_cover");
    expect(showcaseQuery).toContain("source_publish_id = gi.active_publish_id");
    expect(showcaseQuery).toContain("submitted_url ~");
    expect(showcaseQuery).toContain("active_cover.source_publish_id = gi.active_publish_id");
    expect(showcaseQuery).toContain("active_cover.generation >= 1");
  });

  test("showcase cards carry the public card fields, and a signed-in viewer's own like state privately", async () => {
    const social = {
      ...SHOWCASE,
      rows: [
        {
          ...SHOWCASE.rows[0],
          showcase_sort_order: 7,
          tags: ["saas"],
          metadata: { description: "A landing page." },
          models: ["claude-code"],
          like_count: 3,
          liked_by_me: true,
          copy_count: 2,
          submitted_by_name: "Ada",
          author_profile_public: true,
          author_disabled: false,
        },
      ],
    };
    const signedIn = makePool([publicUser(), social]);
    const res = await createUserProfileHandlers(signedIn.pool).handleGetShowcase(
      new Request("http://x"),
      ctx(VISITOR),
      OWNER,
    );
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    expect(body.items[0]).toMatchObject({
      sortOrder: 0,
      tags: ["saas"],
      metadata: { description: "A landing page." },
      models: ["claude-code"],
      like_count: 3,
      liked_by_me: true,
      copy_count: 2,
      author: { id: OWNER, displayName: "Ada", profileUrl: `/u/${OWNER}` },
    });
    expect(res.headers.get("Cache-Control")).toBe("private");
    expect(res.headers.get("Vary")).toBe("Cookie, Authorization");
    const showcaseCall = signedIn.calls.find((call) => call.sql.includes("FROM gallery_items gi"));
    expect(showcaseCall?.params).toEqual([OWNER, VISITOR]);
    expect(showcaseCall?.sql).toContain("viewer_like.user_id = $2::uuid");

    const anonymous = makePool([publicUser(), social]);
    const anonRes = await createUserProfileHandlers(anonymous.pool).handleGetShowcase(
      new Request("http://x"),
      ANON,
      OWNER,
    );
    expect(anonRes.headers.get("Cache-Control")).toBeNull();
    expect(anonymous.calls.find((call) => call.sql.includes("FROM gallery_items gi"))?.params).toEqual([OWNER, null]);
  });

  test("404s the showcase of a private profile for a visitor", async () => {
    const { pool } = makePool([privateUser(), SHOWCASE]);
    await expect(
      createUserProfileHandlers(pool).handleGetShowcase(new Request("http://x"), ctx(VISITOR), OWNER),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("handleReorderShowcase", () => {
  function reorderReq(body: unknown) {
    return new Request("http://x", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("owner reorder updates only own rows (submitted_by guard in SQL + params)", async () => {
    const { pool, calls } = makePool([]);
    const res = await createUserProfileHandlers(pool).handleReorderShowcase(
      reorderReq({ items: [{ id: "g1" }, { id: "g2" }] }),
      ctx(OWNER),
      OWNER,
    );
    expect(res.status).toBe(200);
    const updates = calls.filter((c) => c.sql.includes("UPDATE gallery_items SET showcase_sort_order"));
    expect(updates).toHaveLength(2);
    expect(updates[0]?.sql).toContain("AND submitted_by = $3");
    expect(updates[0]?.params).toEqual([0, "g1", OWNER]);
    expect(updates[1]?.params).toEqual([1, "g2", OWNER]);
    expect(calls.some((c) => c.sql === "COMMIT")).toBe(true);
  });

  test("forbids a non-owner from reordering someone else's showcase", async () => {
    const { pool } = makePool([]);
    await expect(
      createUserProfileHandlers(pool).handleReorderShowcase(reorderReq({ items: [{ id: "g1" }] }), ctx(VISITOR), OWNER),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("rejects an empty items array", async () => {
    const { pool } = makePool([]);
    await expect(
      createUserProfileHandlers(pool).handleReorderShowcase(reorderReq({ items: [] }), ctx(OWNER), OWNER),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

const SHOWCASE_DB_AVAILABLE = await isDbReachable();

test.skipIf(!SHOWCASE_DB_AVAILABLE)(
  "public Showcase excludes same-creator missing, failed and stale covers in real Postgres",
  async () => {
    const { default: pg } = await import("pg");
    const db = new pg.Client({
      connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
    });
    await db.connect();
    try {
      // Connection-local tables exercise the complete handler SQL without
      // touching local application rows or requiring a particular migrated DB.
      await db.query(`CREATE TEMP TABLE users (
      id UUID, name TEXT, avatar_url TEXT, profile_public BOOLEAN,
      disabled BOOLEAN, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
      await db.query(`CREATE TEMP TABLE gallery_items (
      id UUID, title TEXT, category TEXT, thumbnail_url TEXT, access_type TEXT,
      status TEXT, is_published BOOLEAN, run_id UUID, submitted_url TEXT,
      prompt TEXT, submitted_by UUID, showcase_sort_order INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW(), active_publish_id UUID, active_cover_render_id UUID,
      motion_url TEXT, tags JSONB, metadata JSONB, models JSONB, sort_order INTEGER, unrecoverable_reason TEXT
    )`);
      await db.query(`CREATE TEMP TABLE gallery_cover_renders (
      id UUID, gallery_item_id UUID, source_publish_id UUID, status TEXT, generation INTEGER
    )`);
      // The shared public select also joins the frozen publish and counts likes
      // and copies. Temp copies shadow the real tables on a migrated database
      // and stand in for them on an empty one, so the test runs the same on both.
      await db.query("CREATE TEMP TABLE gallery_publishes (id UUID, manifest_hash TEXT, entry_path TEXT, status TEXT)");
      await db.query("CREATE TEMP TABLE gallery_likes (gallery_item_id UUID, user_id UUID)");
      await db.query("CREATE TEMP TABLE gallery_item_copies (gallery_item_id UUID)");
      // The public showcase skips creators the viewer blocked (migration 343).
      await db.query("CREATE TEMP TABLE user_blocks (blocker_id UUID, blocked_id UUID)");
      await db.query("INSERT INTO users (id,name,profile_public,disabled) VALUES ($1,'Public creator',TRUE,FALSE)", [
        OWNER,
      ]);
      const ids = new Map<string, string>();
      for (const state of ["missing", "failed", "stale", "ready"]) {
        const id = crypto.randomUUID(),
          publish = crypto.randomUUID(),
          cover = crypto.randomUUID();
        ids.set(state, id);
        await db.query(
          `INSERT INTO gallery_items (id,title,category,access_type,status,is_published,submitted_by,active_publish_id,active_cover_render_id)
        VALUES ($1,$2,'landing-page','free','approved',TRUE,$3,$4,$5)`,
          [id, state, OWNER, publish, state === "missing" ? null : cover],
        );
        if (state !== "missing")
          await db.query("INSERT INTO gallery_cover_renders VALUES ($1,$2,$3,$4,1)", [
            cover,
            id,
            state === "stale" ? crypto.randomUUID() : publish,
            state === "failed" ? "failed" : "ready",
          ]);
      }
      const query = (sql: string, params?: unknown[]) => db.query(sql, params);
      const pool = { query } as unknown as PgPool;
      const response = await createUserProfileHandlers(pool).handleGetShowcase(
        new Request(`http://localhost/users/${OWNER}/showcase`),
        ANON,
        OWNER,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        items: Array<{ id: string; title: string; cover_video_url: string }>;
        isOwner: boolean;
      };
      expect(body.isOwner).toBe(false);
      const readyId = ids.get("ready");
      if (!readyId) throw new Error("ready control missing");
      expect(body.items.map((item) => item.id)).toEqual([readyId]);
      expect(body.items[0]?.cover_video_url).toMatch(/^\/api\/artifacts\/gallery-covers\/[a-f0-9-]+\/cover\.mp4$/);
      // Prove these negatives were present and otherwise public for the SAME
      // creator, rather than passing because fixtures belonged to somebody else.
      expect(
        (
          await db.query(
            "SELECT count(*)::int AS count FROM gallery_items WHERE submitted_by=$1 AND is_published=TRUE AND status='approved'",
            [OWNER],
          )
        ).rows[0].count,
      ).toBe(4);
    } finally {
      await db.end();
    }
  },
);

test.skipIf(!SHOWCASE_DB_AVAILABLE)(
  "agent time counts prompt-to-last-output per run, splits runs at midnight, skips waits and old runs, in real Postgres",
  async () => {
    const { default: pg } = await import("pg");
    const db = new pg.Client({
      connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
    });
    await db.connect();
    try {
      await db.query(`CREATE TEMP TABLE users (
        id UUID, name TEXT, avatar_url TEXT, profile_public BOOLEAN,
        disabled BOOLEAN, created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
      // The public profile skips creators the viewer blocked (migration 343).
      await db.query("CREATE TEMP TABLE user_blocks (blocker_id UUID, blocked_id UUID)");
      await db.query("CREATE TEMP TABLE tasks (id UUID, created_by UUID, kind TEXT DEFAULT 'agent')");
      await db.query("CREATE TEMP TABLE agent_sessions (id UUID, task_id UUID)");
      await db.query(
        "CREATE TEMP TABLE agent_messages (session_id UUID, seq INT, role TEXT, message_type TEXT, created_at TIMESTAMPTZ, content JSONB DEFAULT '{}')",
      );
      const TASK = "55555555-5555-4555-8555-555555555555";
      const SESSION = "66666666-6666-4666-8666-666666666666";
      await db.query("INSERT INTO users VALUES ($1,'Ada',NULL,TRUE,FALSE,NOW())", [OWNER]);
      await db.query("INSERT INTO tasks (id,created_by) VALUES ($1,$2)", [TASK, OWNER]);
      await db.query("INSERT INTO agent_sessions VALUES ($1,$2)", [SESSION, TASK]);
      // Minutes after a base instant two days ago.
      const rows: [number, string, string, number][] = [
        // Run 1: 10 min of agent work, then it asks a question.
        [1, "user", "message", 0],
        [2, "assistant", "message", 10],
        [3, "assistant", "agent_question", 10],
        // The user answers three hours later — that wait is not agent time.
        // Run 2: 50 more minutes; a late lifecycle row cannot stretch it.
        [4, "user", "agent_answer", 190],
        [5, "tool", "tool_result", 220],
        [6, "assistant", "message", 240],
        [7, "system", "lifecycle", 600],
        // Run 3: a prompt the agent never answered adds nothing.
        [8, "user", "message", 700],
        [9, "system", "error", 710],
        // Run 4: 23:30 → 01:30 next day — 30 min on the first day, 90 on the next.
        [10, "user", "message", 23 * 60 + 30],
        [11, "assistant", "message", 25 * 60 + 30],
        // Run 5: ends exactly at midnight — one hour, and no empty day after it.
        [12, "user", "message", 47 * 60],
        [13, "assistant", "message", 48 * 60],
      ];
      for (const [seq, role, type, minute] of rows) {
        await db.query(
          `INSERT INTO agent_messages VALUES ($1,$2,$3,$4,
             date_trunc('day', NOW() - INTERVAL '2 days') + make_interval(mins => $5))`,
          [SESSION, seq, role, type, minute],
        );
      }
      // A run from over a year ago is outside the grid and never read.
      await db.query(
        `INSERT INTO agent_messages VALUES
           ($1, 1, 'user', 'message', NOW() - INTERVAL '400 days'),
           ($1, 2, 'assistant', 'message', NOW() - INTERVAL '400 days' + INTERVAL '5 hours')`,
        ["77777777-7777-4777-8777-777777777777"],
      );
      await db.query("INSERT INTO agent_sessions VALUES ($1,$2)", ["77777777-7777-4777-8777-777777777777", TASK]);
      const pool = { query: (sql: string, params?: unknown[]) => db.query(sql, params) } as unknown as PgPool;
      const res = await createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ANON, OWNER);
      const body = (await res.json()) as {
        profile: {
          totalAgentSeconds: number;
          longestRunSeconds: number;
          activity: { date: string; seconds: number }[];
        };
      };
      expect(body.profile.totalAgentSeconds).toBe(4 * 60 * 60);
      expect(body.profile.longestRunSeconds).toBe(2 * 60 * 60);
      expect(body.profile.activity.map((d) => d.seconds)).toEqual([90 * 60, 150 * 60]);
    } finally {
      await db.end();
    }
  },
);

test.skipIf(!SHOWCASE_DB_AVAILABLE)(
  "a cross-chat post into an old chat no longer makes a 1.7-month longest run; peaks and the favourite model come from the same read, in real Postgres",
  async () => {
    const { default: pg } = await import("pg");
    const db = new pg.Client({
      connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
    });
    await db.connect();
    try {
      await db.query(`CREATE TEMP TABLE users (
        id UUID, name TEXT, avatar_url TEXT, profile_public BOOLEAN,
        disabled BOOLEAN, created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
      await db.query("CREATE TEMP TABLE user_blocks (blocker_id UUID, blocked_id UUID)");
      await db.query("CREATE TEMP TABLE tasks (id UUID, created_by UUID, kind TEXT DEFAULT 'agent')");
      await db.query("CREATE TEMP TABLE agent_sessions (id UUID, task_id UUID)");
      await db.query(
        "CREATE TEMP TABLE agent_messages (session_id UUID, seq INT, role TEXT, message_type TEXT, created_at TIMESTAMPTZ, content JSONB)",
      );
      const TASK = "55555555-5555-4555-8555-555555555555";
      const OLD_CHAT = "66666666-6666-4666-8666-666666666661";
      const CHAT_B = "66666666-6666-4666-8666-666666666662";
      await db.query("INSERT INTO users VALUES ($1,'Ada',NULL,TRUE,FALSE,NOW())", [OWNER]);
      await db.query("INSERT INTO tasks (id,created_by) VALUES ($1,$2)", [TASK, OWNER]);
      await db.query("INSERT INTO agent_sessions VALUES ($1,$2), ($3,$2)", [OLD_CHAT, TASK, CHAT_B]);
      const insert = (session: string, seq: number, role: string, type: string, at: string, content: unknown = {}) =>
        db.query(`INSERT INTO agent_messages VALUES ($1,$2,$3,$4,${at},$5::jsonb)`, [
          session,
          seq,
          role,
          type,
          JSON.stringify(content),
        ]);
      const opus = { executionContext: { provider: "claude", model: "claude-opus-5" } };
      // The old chat: a one-hour run 52 days ago (about 1.7 months), then nothing...
      await insert(OLD_CHAT, 1, "user", "message", "NOW() - INTERVAL '52 days'");
      await insert(OLD_CHAT, 2, "assistant", "message", "NOW() - INTERVAL '52 days' + INTERVAL '1 hour'");
      // ...until another chat's agent posts into it today. The note lands before the
      // delivery turn's user row, so it used to end the 52-day-old run.
      await insert(OLD_CHAT, 3, "assistant", "message", "NOW() - INTERVAL '3 hours'", {
        agentPost: { fromChatId: CHAT_B },
        text: "Hi from the other chat",
      });
      // The delivery turn itself: 30 minutes of real work.
      await insert(OLD_CHAT, 4, "user", "message", "NOW() - INTERVAL '3 hours'", opus);
      await insert(OLD_CHAT, 5, "assistant", "message", "NOW() - INTERVAL '150 minutes'");
      // Chat B: a two-hour run overlapping the delivery turn, on Codex.
      await insert(CHAT_B, 1, "user", "message", "NOW() - INTERVAL '4 hours'", {
        executionContext: { provider: "codex", model: "gpt-5.6-terra" },
      });
      await insert(CHAT_B, 2, "tool", "tool_result", "NOW() - INTERVAL '2 hours'");
      // And a later Opus prompt the agent has not answered yet: chosen, but no time.
      await insert(CHAT_B, 3, "user", "message", "NOW() - INTERVAL '1 minute'", opus);

      const pool = { query: (sql: string, params?: unknown[]) => db.query(sql, params) } as unknown as PgPool;
      const res = await createUserProfileHandlers(pool).handleGetProfile(new Request("http://x"), ANON, OWNER);
      const body = (await res.json()) as {
        profile: {
          totalAgentSeconds: number;
          longestRunSeconds: number;
          activity: { date: string; seconds: number; peak_agents: number }[];
          favourite_this_week: unknown;
        };
      };
      // Before the fix the old run ran from its prompt to the post: about 52 days.
      expect(body.profile.longestRunSeconds).toBe(2 * 60 * 60);
      expect(body.profile.totalAgentSeconds).toBe((60 + 30 + 120) * 60);
      // The 30-minute delivery turn ran inside chat B's two hours.
      expect(Math.max(...body.profile.activity.map((d) => d.peak_agents))).toBe(2);
      expect(body.profile.favourite_this_week).toEqual({ model: "claude-opus-5", provider: "claude", turns: 2 });
    } finally {
      await db.end();
    }
  },
);
