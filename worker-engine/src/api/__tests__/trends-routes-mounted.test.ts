/**
 * Proves the Trends social routes are mounted through server-route-entries →
 * server.ts, and that the greedy `trends.get` matcher does not swallow them.
 * An auth route with no token returns 401 (not 404); the optional-auth
 * sections route answers anonymously from its own handler.
 */
import { describe, expect, test } from "bun:test";
import { createServer } from "../server.ts";

function fakePool() {
  const client = { query: async () => ({ rows: [] }), release: () => {} };
  return { query: async () => ({ rows: [] }), connect: async () => client } as never;
}

function boot() {
  return createServer({ pool: fakePool(), redis: {}, eventBus: {}, eventStore: {}, port: 0 } as never);
}

const ITEM = "00000000-0000-4000-8000-000000000001";

describe("trends social routes mounting", () => {
  test("auth routes answer 401 without a token instead of 404", async () => {
    const server = boot();
    try {
      const requests = [
        new Request(`http://test/trends/${ITEM}/like`, { method: "POST" }),
        new Request(`http://test/trends/${ITEM}/like`, { method: "DELETE" }),
        new Request(`http://test/trends/${ITEM}/preview-link`, { method: "POST" }),
        new Request("http://test/me/liked-trends"),
        new Request("http://test/trends/detect", { method: "POST", body: "{}" }),
        new Request("http://test/admin/gallery/categories/reorder", { method: "POST", body: "{}" }),
      ];
      for (const req of requests) {
        const res = await server.server.fetch(req);
        expect({ path: new URL(req.url).pathname, method: req.method, status: res.status }).toEqual({
          path: new URL(req.url).pathname,
          method: req.method,
          status: 401,
        });
      }
    } finally {
      server.stop();
    }
  });

  // #5307: `/trends/detect` is POST-only. A GET fell into the greedy detail matcher and sent
  // "detect" to Postgres as a uuid, which answered a 500 (Sentry SOMIC-PROD-J).
  test("a non-uuid trend id is the router's 404 and never reaches the database", async () => {
    const queries: string[] = [];
    const query = async (sql: string) => {
      queries.push(sql);
      return { rows: [] };
    };
    const client = { query, release: () => {} };
    const pool = { query, connect: async () => client };
    // Production requires auth: an anonymous GET of a non-uuid id must still be a 404, not a 401.
    const server = createServer({
      pool,
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      requireAuth: true,
    } as never);
    try {
      for (const req of [
        new Request("http://test/trends/detect"),
        new Request("http://test/trends/not-a-uuid/similar"),
        new Request("http://test/trends/not-a-uuid/files"),
        new Request("http://test/trends/not-a-uuid/uploads/cover.png"),
        new Request("http://test/trends/not-a-uuid/uploads/cover.png", { method: "HEAD" }),
      ]) {
        queries.length = 0;
        const res = await server.server.fetch(req);
        const path = `${req.method} ${new URL(req.url).pathname}`;
        expect({ path, status: res.status }).toEqual({ path, status: 404 });
        expect({ path, queries: queries.filter((sql) => /gallery_items/i.test(sql)) }).toEqual({ path, queries: [] });
      }

      // A POST to a non-uuid item is no route at all: anonymous it is the server's 401 (POST needs
      // auth anyway), and it never reaches the database either way.
      queries.length = 0;
      const like = await server.server.fetch(new Request("http://test/trends/not-a-uuid/like", { method: "POST" }));
      expect([401, 404]).toContain(like.status);
      expect(queries.filter((sql) => /gallery_items/i.test(sql))).toEqual([]);

      // A real id still reaches the detail handler: it queries the gallery and answers its own 404.
      queries.length = 0;
      const item = await server.server.fetch(new Request(`http://test/trends/${ITEM}`));
      expect(item.status).toBe(404);
      expect(queries.some((sql) => /gallery_items/i.test(sql))).toBe(true);
    } finally {
      server.stop();
    }
  });

  test("GET /trends/sections reaches the sections handler, not the trend detail route", async () => {
    const server = boot();
    try {
      const res = await server.server.fetch(new Request("http://test/trends/sections"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { sections?: unknown };
      expect(Array.isArray(body.sections)).toBe(true);
    } finally {
      server.stop();
    }
  });

  test("a preview path with no valid token is a plain 404, never an auth prompt or a file", async () => {
    const server = boot();
    try {
      for (const path of [
        "/artifacts/gallery-preview/not-a-token/index.html",
        "/artifacts/gallery-preview/x.y/../../gallery/state.json",
        `/artifacts/gallery/${ITEM}/state.json`,
      ]) {
        const res = await server.server.fetch(new Request(`http://test${path}`));
        expect({ path, status: res.status }).toEqual({ path, status: 404 });
      }
    } finally {
      server.stop();
    }
  });
});
