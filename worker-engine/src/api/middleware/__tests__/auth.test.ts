/**
 * Auth middleware token extraction — covers the three fallback sources:
 * Authorization header → `?access_token=` query string → Cookie. The query
 * one is the SSE escape hatch (EventSource can't set headers).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as Sentry from "@sentry/bun";

import type { PgPool } from "@/db/pool.ts";
import { withSentryRequestScope } from "@/monitoring/sentry.ts";
import { createAuthMiddleware } from "../auth.ts";

interface SessionRow {
  user_id: string;
  email: string;
  name: string;
  user_role: string;
  avatar_url: string | null;
  team_id: string | null;
  team_name: string | null;
  team_role: string | null;
  impersonated_by_user_id?: string | null;
  refresh_eligible: boolean;
}

function makePool(matchToken: string, row: SessionRow): PgPool;
function makePool(rowsByToken: Record<string, SessionRow>): PgPool;
function makePool(matchTokenOrRows: string | Record<string, SessionRow>, row?: SessionRow): PgPool {
  const rowsByToken =
    typeof matchTokenOrRows === "string" ? { [matchTokenOrRows]: row as SessionRow } : matchTokenOrRows;
  return {
    async query<T>(_sql: string, params: unknown[]): Promise<{ rows: T[] }> {
      const token = params[0] as string;
      const matched = rowsByToken[token];
      return { rows: matched ? [matched as unknown as T] : [] };
    },
  } as unknown as PgPool;
}

function makeRefreshTrackingPool(matchToken: string, row: SessionRow, refreshSucceeds = true, sessionAdmitted = true) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const events: string[] = [];
  const pool = {
    async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[] }> {
      queries.push({ sql, params });
      if (sql.includes("UPDATE sessions")) {
        events.push("refresh-update");
        return { rows: refreshSucceeds ? ([{ id: "s-1" }] as unknown as T[]) : [] };
      }
      return { rows: sessionAdmitted && params[0] === matchToken ? ([row] as unknown as T[]) : [] };
    },
  } as unknown as PgPool;
  return { pool, queries, events };
}

const SESSION: SessionRow = {
  user_id: "u-1",
  email: "x@y",
  name: "X",
  user_role: "user",
  avatar_url: null,
  team_id: "t-1",
  team_name: "T",
  team_role: "owner",
  refresh_eligible: false,
};

const ADMIN_SESSION: SessionRow = {
  ...SESSION,
  user_id: "admin-1",
  email: "admin@y",
  name: "Admin",
  user_role: "admin",
};

describe("withAuth — token extraction", () => {
  const handler = async (_req: Request, ctx: { userId: string; sessionToken: string }) =>
    new Response(JSON.stringify({ userId: ctx.userId, sessionToken: ctx.sessionToken }), { status: 200 });

  it("accepts an Authorization: Bearer header", async () => {
    const pool = makePool("hdr-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/runs/abc/events", { headers: { Authorization: "Bearer hdr-token" } }),
    );
    expect(res.status).toBe(200);
  });

  it("propagates impersonation provenance from the authenticated session", async () => {
    const pool = makePool("impersonated-token", {
      ...SESSION,
      impersonated_by_user_id: "admin-1",
    });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(async (_req, ctx) =>
      Response.json({ impersonatedByUserId: ctx.impersonatedByUserId ?? null }),
    )(new Request("https://x/api/tasks/task-1", { headers: { Authorization: "Bearer impersonated-token" } }));

    expect(await res.json()).toEqual({ impersonatedByUserId: "admin-1" });
  });

  it("accepts a local somic_session cookie on http", async () => {
    const pool = makePool("cookie-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("http://x/api/runs/abc/events", { headers: { Cookie: "somic_session=cookie-token; foo=bar" } }),
    );
    expect(res.status).toBe(200);
  });

  it("rejects legacy somic_session cookies on https", async () => {
    const pool = makePool("cookie-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);

    await expect(
      withAuth(handler as never)(
        new Request("https://x/api/runs/abc/events", { headers: { Cookie: "somic_session=cookie-token; foo=bar" } }),
      ),
    ).rejects.toThrow(/Authentication required/);
  });

  it("accepts a host-only __Host session cookie on https", async () => {
    const pool = makePool("host-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/runs/abc/events", { headers: { Cookie: "__Host-somic_session=host-token" } }),
    );
    expect(res.status).toBe(200);
  });

  it("accepts ?access_token= as a fallback for EventSource (SSE)", async () => {
    const pool = makePool("qs-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(new Request("https://x/api/runs/abc/events?access_token=qs-token"));
    expect(res.status).toBe(200);
  });

  it("rejects when no token is present in any source", async () => {
    const pool = makePool("never", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    await expect(withAuth(handler as never)(new Request("https://x/api/runs/abc/events"))).rejects.toThrow(
      /Authentication required/,
    );
  });

  it("rejects every connect prefix from headers and access_token before a session query", async () => {
    for (const prefix of ["awsk_", "awat_", "awrt_", "awac_"]) {
      let queries = 0;
      const pool = {
        async query() {
          queries += 1;
          return { rows: [] };
        },
      } as unknown as PgPool;
      const { withAuth } = createAuthMiddleware(pool);
      const token = `${prefix}${"A".repeat(43)}`;
      await expect(
        withAuth(handler as never)(
          new Request("https://x/api/tasks", { headers: { Authorization: `Bearer ${token}` } }),
        ),
      ).rejects.toThrow("only valid on /mcp");
      await expect(
        withAuth(handler as never)(new Request(`https://x/api/tasks?access_token=${token}`)),
      ).rejects.toThrow("only valid on /mcp");
      expect(queries).toBe(0);
    }
  });

  it("prefers header over query param when both are sent", async () => {
    const querySession: SessionRow = { ...SESSION, user_id: "query-user" };
    const pool = makePool({ "hdr-token": SESSION, "query-token": querySession });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/runs/abc/events?access_token=query-token", {
        headers: { Authorization: "Bearer hdr-token" },
      }),
    );
    const body = await res.json();
    expect(body).toEqual({ userId: "u-1", sessionToken: "hdr-token" });
  });

  it("falls back to access_token when a secure cookie is stale", async () => {
    const pool = makePool({ "admin-token": ADMIN_SESSION });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/agent/sessions/session-1/events?access_token=admin-token", {
        headers: { Cookie: "__Host-somic_session=expired-user-token" },
      }),
    );
    const body = await res.json();
    expect(body).toEqual({ userId: "admin-1", sessionToken: "admin-token" });
  });

  it("falls back to a valid cookie when Authorization is stale", async () => {
    const pool = makePool({ "cookie-token": SESSION });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/tasks/task-1", {
        headers: { Authorization: "Bearer expired-local-token", Cookie: "__Host-somic_session=cookie-token" },
      }),
    );
    const body = await res.json();
    expect(body).toEqual({ userId: "u-1", sessionToken: "cookie-token" });
  });

  it("uses explicit access_token before cookie when both are valid", async () => {
    const pool = makePool({ "admin-token": ADMIN_SESSION, "user-cookie-token": SESSION });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/agent/sessions/session-1/events?access_token=admin-token", {
        headers: { Cookie: "__Host-somic_session=user-cookie-token" },
      }),
    );
    const body = await res.json();
    expect(body).toEqual({ userId: "admin-1", sessionToken: "admin-token" });
  });

  it("does not issue a refresh update for a fresh cookie session", async () => {
    const { pool, queries } = makeRefreshTrackingPool("cookie-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/tasks/task-1", { headers: { Cookie: "__Host-somic_session=cookie-token" } }),
    );

    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(0);
    const admission = queries.find(({ sql }) => sql.includes("FROM sessions"));
    expect(admission).toEqual({
      sql: expect.stringContaining("s.expires_at > NOW()"),
      params: ["cookie-token", 23 * 24 * 60 * 60 * 1000],
    });
    expect(admission?.sql).toContain(
      "s.expires_at <= NOW() + ($2::bigint * INTERVAL '1 millisecond') AS refresh_eligible",
    );
  });

  it("extends a session at PostgreSQL's exact refresh threshold and re-issues the secure cookie", async () => {
    const { pool, queries, events } = makeRefreshTrackingPool("cookie-token", {
      ...SESSION,
      refresh_eligible: true,
    });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(async (...args) => {
      events.push("handler");
      return handler(...args);
    })(new Request("https://x/api/tasks/task-1", { headers: { Cookie: "__Host-somic_session=cookie-token" } }));

    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toBe(
      "__Host-somic_session=cookie-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    );
    const update = queries.find(({ sql }) => sql.includes("UPDATE sessions"));
    expect(update).toEqual({
      sql: expect.stringContaining("expires_at > NOW()"),
      params: ["cookie-token", 30 * 24 * 60 * 60 * 1000],
    });
    expect(update?.sql).not.toContain("expires_at <=");
    expect(events).toEqual(["handler", "refresh-update"]);
  });

  it("does not re-issue a cookie when PostgreSQL rejects a concurrent expiry during conditional refresh", async () => {
    const { pool, queries } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true }, false);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/tasks/task-1", { headers: { Cookie: "__Host-somic_session=cookie-token" } }),
    );

    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(1);
  });

  it("does not refresh a session that PostgreSQL rejects as expired", async () => {
    const { pool, queries } = makeRefreshTrackingPool("cookie-token", SESSION, true, false);
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(async (_req, ctx) => new Response(ctx.userId))(
      new Request("https://x/api/tasks/task-1", { headers: { Cookie: "__Host-somic_session=cookie-token" } }),
    );

    expect(await res.text()).toBe("");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(0);
  });

  it("extends an old valid bearer session and re-issues the session cookie", async () => {
    const { pool, queries, events } = makeRefreshTrackingPool("bearer-token", {
      ...SESSION,
      refresh_eligible: true,
    });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(async (...args) => {
      events.push("handler");
      return handler(...args);
    })(new Request("https://x/api/tasks/task-1", { headers: { Authorization: "Bearer bearer-token" } }));

    expect(res.headers.get("Set-Cookie")).toBe(
      "__Host-somic_session=bearer-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    );
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(1);
    expect(events).toEqual(["handler", "refresh-update"]);
  });

  it("establishes the session cookie for a fresh bearer session with no browser cookie", async () => {
    // <img>/browser-native requests can only send the cookie — a bearer-only
    // browser must get it healed on its next API call, without a DB refresh.
    const { pool, queries } = makeRefreshTrackingPool("bearer-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/tasks/task-1", { headers: { Authorization: "Bearer bearer-token" } }),
    );

    expect(res.headers.get("Set-Cookie")).toBe(
      "__Host-somic_session=bearer-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    );
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(0);
  });

  it("re-syncs the session cookie when it differs from the winning bearer token", async () => {
    const { pool } = makeRefreshTrackingPool("bearer-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/tasks/task-1", {
        headers: { Authorization: "Bearer bearer-token", Cookie: "__Host-somic_session=stale-cookie-token" },
      }),
    );

    expect(res.headers.get("Set-Cookie")).toBe(
      "__Host-somic_session=bearer-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    );
  });

  it("does not re-issue a matching cookie on a fresh bearer request", async () => {
    const { pool } = makeRefreshTrackingPool("bearer-token", SESSION);
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("https://x/api/tasks/task-1", {
        headers: { Authorization: "Bearer bearer-token", Cookie: "__Host-somic_session=bearer-token" },
      }),
    );

    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("extends an old valid query-token session without issuing a cookie", async () => {
    const { pool, queries } = makeRefreshTrackingPool("query-token", {
      ...SESSION,
      refresh_eligible: true,
    });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(new Request("https://x/api/tasks/task-1?access_token=query-token"));

    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(1);
  });

  it("re-issues a local cookie without adding Secure", async () => {
    const { pool } = makeRefreshTrackingPool("local-cookie-token", {
      ...SESSION,
      refresh_eligible: true,
    });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(handler as never)(
      new Request("http://x/api/tasks/task-1", { headers: { Cookie: "somic_session=local-cookie-token" } }),
    );

    expect(res.headers.get("Set-Cookie")).toBe(
      "somic_session=local-cookie-token; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000",
    );
  });

  it("does not refresh before a handler rejection", async () => {
    const { pool, queries } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true });
    const { withAuth } = createAuthMiddleware(pool);

    await expect(
      withAuth(async () => {
        throw new Error("handler failed");
      })(new Request("https://x/api/tasks/task-1", { headers: { Cookie: "__Host-somic_session=cookie-token" } })),
    ).rejects.toThrow("handler failed");

    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(0);
  });

  it("does not overwrite a logout-style session-cookie clearing response", async () => {
    const { pool } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(async () => {
      const headers = new Headers();
      headers.append("Set-Cookie", "__Host-somic_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
      return new Response(null, { headers });
    })(new Request("https://x/api/logout", { headers: { Cookie: "__Host-somic_session=cookie-token" } }));

    expect(res.headers.getSetCookie()).toEqual([
      "__Host-somic_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
    ]);
  });

  it("does not overwrite a handler-issued replacement session cookie", async () => {
    const { pool } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true });
    const { withAuth } = createAuthMiddleware(pool);
    const res = await withAuth(async () => {
      const headers = new Headers();
      headers.append(
        "Set-Cookie",
        "__Host-somic_session=replacement-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
      );
      return new Response(null, { headers });
    })(new Request("https://x/api/login", { headers: { Cookie: "__Host-somic_session=cookie-token" } }));

    expect(res.headers.getSetCookie()).toEqual([
      "__Host-somic_session=replacement-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    ]);
  });
});

describe("withOptionalAuth — anonymous degradation", () => {
  const handler = async (_req: Request, ctx: { userId: string; sessionToken: string }) =>
    new Response(JSON.stringify({ userId: ctx.userId, sessionToken: ctx.sessionToken }), { status: 200 });

  it("passes anonymous context when no token is present", async () => {
    const pool = makePool("never", SESSION);
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(handler as never)(
      new Request("https://x/api/agent/sessions/s-1/guest-comments"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: "", sessionToken: "" });
  });

  it("resolves a valid token to the real user", async () => {
    const pool = makePool("good-token", SESSION);
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(handler as never)(
      new Request("https://x/api/agent/sessions/s-1/guest-comments", {
        headers: { Authorization: "Bearer good-token" },
      }),
    );
    expect(await res.json()).toEqual({ userId: "u-1", sessionToken: "good-token" });
  });

  it("degrades a stale/invalid token to anonymous instead of 401", async () => {
    const pool = makePool("good-token", SESSION);
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(handler as never)(
      new Request("https://x/api/agent/sessions/s-1/guest-comments", {
        headers: { Authorization: "Bearer dead-browser-token" },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: "", sessionToken: "" });
  });

  it("does not refresh an invalid optional-auth credential", async () => {
    const { pool, queries } = makeRefreshTrackingPool("never", SESSION);
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(handler as never)(
      new Request("https://x/api/agent/sessions/s-1/guest-comments", {
        headers: { Authorization: "Bearer stale-token" },
      }),
    );

    expect(await res.json()).toEqual({ userId: "", sessionToken: "" });
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(0);
  });

  it("refreshes an eligible optional-auth cookie session after the handler and re-issues its cookie", async () => {
    const { pool, queries, events } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true });
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(async (...args) => {
      events.push("handler");
      return handler(...args);
    })(
      new Request("https://x/api/agent/sessions/s-1/guest-comments", {
        headers: { Cookie: "__Host-somic_session=cookie-token" },
      }),
    );

    expect(await res.json()).toEqual({ userId: "u-1", sessionToken: "cookie-token" });
    expect(events).toEqual(["handler", "refresh-update"]);
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(1);
    expect(res.headers.get("Set-Cookie")).toBe(
      "__Host-somic_session=cookie-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    );
  });

  it("refreshes an eligible optional-auth bearer session and re-issues the session cookie", async () => {
    const { pool, queries } = makeRefreshTrackingPool("bearer-token", { ...SESSION, refresh_eligible: true });
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(handler as never)(
      new Request("https://x/api/agent/sessions/s-1/guest-comments", {
        headers: { Authorization: "Bearer bearer-token" },
      }),
    );

    expect(await res.json()).toEqual({ userId: "u-1", sessionToken: "bearer-token" });
    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(1);
    expect(res.headers.get("Set-Cookie")).toBe(
      "__Host-somic_session=bearer-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
    );
  });

  it("never issues a session cookie for an anonymous optional-auth request", async () => {
    const { pool } = makeRefreshTrackingPool("never", SESSION);
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(handler as never)(
      new Request("https://x/api/agent/sessions/s-1/guest-comments"),
    );

    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("does not refresh an eligible optional-auth session before a handler rejection", async () => {
    const { pool, queries } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true });
    const { withOptionalAuth } = createAuthMiddleware(pool);

    await expect(
      withOptionalAuth(async () => {
        throw new Error("handler failed");
      })(
        new Request("https://x/api/agent/sessions/s-1/guest-comments", {
          headers: { Cookie: "__Host-somic_session=cookie-token" },
        }),
      ),
    ).rejects.toThrow("handler failed");

    expect(queries.filter(({ sql }) => sql.includes("UPDATE sessions"))).toHaveLength(0);
  });

  it("keeps an optional-auth handler-owned session clear authoritative", async () => {
    const { pool } = makeRefreshTrackingPool("cookie-token", { ...SESSION, refresh_eligible: true });
    const { withOptionalAuth } = createAuthMiddleware(pool);
    const res = await withOptionalAuth(async () => {
      const headers = new Headers();
      headers.append("Set-Cookie", "__Host-somic_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
      return new Response(null, { headers });
    })(
      new Request("https://x/api/agent/sessions/s-1/guest-comments", {
        headers: { Cookie: "__Host-somic_session=cookie-token" },
      }),
    );

    expect(res.headers.getSetCookie()).toEqual([
      "__Host-somic_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
    ]);
  });
});

/**
 * The identity wiring itself: an Issue filed while a route handler runs must
 * carry the caller, and an anonymous request must carry nobody.
 *
 * Asserted here rather than only in `monitoring/__tests__/sentry-user-identity.test.ts`
 * because that suite proves the helper works, not that the boundary uses it.
 * `buildAuthContext` is the sole production origin of an `AuthContext`, so
 * these two wrappers are the whole surface — a route that lost its wrapper
 * would leave every Issue it files with `userCount: 0` while both suites
 * stayed green.
 */
describe("auth boundary — Sentry identity", () => {
  const capturedUserIds: Array<string | number | undefined> = [];

  beforeAll(() => {
    Sentry.init({
      dsn: "https://key@example.ingest.sentry.io/1",
      beforeSend: (event) => {
        capturedUserIds.push(event.user?.id);
        return null;
      },
      transport: () => ({ send: async () => ({}), flush: async () => true }),
    });
  });

  afterAll(async () => {
    await Sentry.flush(1000);
    Sentry.getGlobalScope().setClient(undefined);
    Sentry.getCurrentScope().setClient(undefined);
    Sentry.getIsolationScope().setClient(undefined);
  });

  it("puts the authenticated caller on an Issue filed AFTER the handler threw", async () => {
    capturedUserIds.length = 0;
    const { withAuth } = createAuthMiddleware(makePool("tok", SESSION));

    // Production order: withErrorHandler(withAuth(handler)). The Issue is filed
    // by the OUTER frame, after the handler unwound, so this is the shape that
    // proves the wiring — capturing inside the handler would pass either way.
    const inner = withAuth(async () => {
      throw new Error("from handler");
    });
    await withSentryRequestScope(async () => {
      try {
        await inner(new Request("https://x/api/thing", { headers: { Authorization: "Bearer tok" } }));
      } catch (err) {
        Sentry.captureException(err);
      }
    });
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual([SESSION.user_id]);
  });

  it("files no user for an anonymous optional-auth request", async () => {
    capturedUserIds.length = 0;
    const { withOptionalAuth } = createAuthMiddleware(makePool("tok", SESSION));

    const inner = withOptionalAuth(async () => {
      throw new Error("from handler");
    });
    await withSentryRequestScope(async () => {
      try {
        await inner(new Request("https://x/api/thing"));
      } catch (err) {
        Sentry.captureException(err);
      }
    });
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual([undefined]);
  });
});
