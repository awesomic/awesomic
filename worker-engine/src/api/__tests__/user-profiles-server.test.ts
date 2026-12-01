import { describe, expect, test } from "bun:test";
import { createServer } from "../server.ts";

const USER_ID = "22222222-2222-4222-8222-222222222222";

describe("user profile server routes", () => {
  test("GET /users/:id/profile is mounted as a public read when requireAuth is enabled", async () => {
    const pool = new UserProfileServerPool();
    const server = createTestServer(pool, true);

    try {
      const res = await server.server.fetch(new Request(`http://test/users/${USER_ID}/profile`));

      expect(res.status).toBe(200);
      const body = (await res.json()) as { profile: { id: string; totalAgentSeconds: number; isOwner: boolean } };
      expect(body.profile).toMatchObject({ id: USER_ID, totalAgentSeconds: 120, isOwner: false });
      expect(pool.queries.some((sql) => sql.includes("FROM users WHERE id = $1 AND disabled = FALSE"))).toBe(true);
    } finally {
      server.stop();
    }
  });

  test("GET /users/%zz/profile answers 400, not an unauthenticated 500", async () => {
    const pool = new UserProfileServerPool();
    const server = createTestServer(pool, true);

    try {
      // Regression for #2000. Path matching decodes params before the auth
      // check, so an invalid percent-escape used to throw a bare URIError out
      // of `fetch` — which has no catch — with no credential required.
      const res = await server.server.fetch(new Request("http://test/users/%zz/profile"));

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(pool.queries).toHaveLength(0);
    } finally {
      server.stop();
    }
  });

  test("PATCH /users/:id/showcase/reorder remains auth-gated when requireAuth is enabled", async () => {
    const server = createTestServer(new UserProfileServerPool(), true);

    try {
      const res = await server.server.fetch(
        new Request(`http://test/users/${USER_ID}/showcase/reorder`, {
          method: "PATCH",
          body: JSON.stringify({ items: [{ id: "item-1" }] }),
        }),
      );

      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });
});

function createTestServer(pool: UserProfileServerPool, requireAuth = false) {
  return createServer({
    pool: pool as never,
    redis: {} as never,
    eventBus: {
      emit: async () => {},
      subscribe: () => () => {},
      shutdown: async () => {},
    } as never,
    eventStore: {
      append: async () => {},
      getEvents: async () => [],
    } as never,
    port: 0,
    requireAuth,
  });
}

class UserProfileServerPool {
  queries: string[] = [];

  async query<T>(sql: string): Promise<{ rows: T[]; rowCount: number }> {
    this.queries.push(sql);

    if (sql.includes("FROM users WHERE id = $1 AND disabled = FALSE")) {
      return {
        rows: [
          {
            id: USER_ID,
            name: "Ada",
            avatar_url: null,
            profile_public: true,
            created_at: "2026-01-01T00:00:00.000Z",
          },
        ] as T[],
        rowCount: 1,
      };
    }

    if (sql.includes("JOIN agent_messages")) {
      const startedMs = Date.parse("2026-05-31T10:00:00Z");
      return {
        rows: [{ started_ms: startedMs, ended_ms: startedMs + 120_000, model: null, provider: null }] as T[],
        rowCount: 1,
      };
    }

    return { rows: [], rowCount: 0 };
  }
}
