/**
 * Tests for `withVideoProjectAccess` middleware — unit-scoped (no real DB).
 * Mocks the minimum `PgPool.query` surface; mirrors project-access.test.ts.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "../auth.ts";
import { createVideoProjectAccessMiddleware, videoProjectIdFromPath } from "../video-project-access.ts";

const VALID_ID = "11111111-1111-4111-8111-111111111111";

describe("videoProjectIdFromPath", () => {
  test("extracts capture group", () => {
    const pattern = /\/api\/video-projects\/([^/]+)(?:\/|$)/;
    const resolver = videoProjectIdFromPath(pattern);
    const r = new Request(`http://x.example/api/video-projects/${VALID_ID}/graph`);
    expect(resolver(r, {} as AuthContext)).toBe(VALID_ID);
  });
  test("returns null on no match", () => {
    const pattern = /\/api\/video-projects\/([^/]+)(?:\/|$)/;
    const resolver = videoProjectIdFromPath(pattern);
    const r = new Request("http://x.example/unrelated/path");
    expect(resolver(r, {} as AuthContext)).toBe(null);
  });
});

interface MockRow {
  rows: unknown[];
}

function makeMockPool(responses: MockRow[]): {
  pool: { query: (sql: string, params: unknown[]) => Promise<MockRow> };
} {
  let i = 0;
  return {
    pool: {
      query: async (_sql: string, _params: unknown[]) => responses[i++] ?? { rows: [] },
    },
  };
}

const AUTH_CTX: AuthContext = {
  userId: "u1",
  email: "u@x",
  name: "u",
  userRole: "user",
  sessionToken: "s",
  teamId: "team-1",
  teamName: "Team",
  teamRole: "owner",
};

describe("withVideoProjectAccess integration", () => {
  test("happy path — team matches, handler runs with videoProjectId + videoProject", async () => {
    const { pool } = makeMockPool([{ rows: [{ id: VALID_ID, team_id: "team-1", status: "draft", created_by: "u1" }] }]);
    // biome-ignore lint/suspicious/noExplicitAny: simplified mock pool satisfies the PgPool.query shape we use
    const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool as any);
    const handler = async (_req: Request, ctx: { videoProjectId: string }) => new Response(ctx.videoProjectId);
    const wrapped = withVideoProjectAccess(() => VALID_ID)(handler);
    const res = await wrapped(new Request(`http://x/api/video-projects/${VALID_ID}`), AUTH_CTX);
    expect(await res.text()).toBe(VALID_ID);
  });

  test("different team → 404 NotFound (existence not leaked)", async () => {
    const { pool } = makeMockPool([{ rows: [{ id: VALID_ID, team_id: "team-2", status: "draft", created_by: "u9" }] }]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withVideoProjectAccess(() => VALID_ID)(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("missing project → 404 NotFound", async () => {
    const { pool } = makeMockPool([{ rows: [] }]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withVideoProjectAccess(() => VALID_ID)(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("malformed id → 400 ValidationError", async () => {
    const { pool } = makeMockPool([]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withVideoProjectAccess(() => "not-a-uuid")(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "ValidationError",
    });
  });

  test("missing teamId → 404 (cannot address any project)", async () => {
    const { pool } = makeMockPool([]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withVideoProjectAccess(() => VALID_ID)(handler);
    await expect(wrapped(new Request("http://x"), { ...AUTH_CTX, teamId: null })).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("resolver returns null → 404 (malformed URL)", async () => {
    const { pool } = makeMockPool([]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withVideoProjectAccess(() => null)(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });
});
