import { describe, expect, test } from "bun:test";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createServerInviteHandlers } from "../server-invite-handlers.ts";

const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_TEAM_ID = "33333333-3333-4333-8333-333333333333";
const ctx = { userId: "11111111-1111-4111-8111-111111111111", teamId: TEAM_ID } as AuthContext;

function handlersWith(pool: PgPool = {} as PgPool) {
  return createServerInviteHandlers({
    pool,
    internalAdmissionMode: "public",
    options: {},
    withAuth: (handler: AuthHandler) => (req: Request) => handler(req, ctx),
  });
}

async function expectNotFound(response: Response) {
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Not Found", code: "NOT_FOUND" });
}

describe("server invite handlers", () => {
  test("put create, list, revoke and accept behind auth, and leave validate and register public", async () => {
    const handlers = createServerInviteHandlers({
      pool: {} as PgPool,
      internalAdmissionMode: "public",
      options: {},
      // Every authenticated handler answers 401 without running; a public one runs and,
      // given an empty token, answers 404.
      withAuth: () => async () => new Response(null, { status: 401 }),
    });
    expect(Object.keys(handlers).sort()).toEqual([
      "wrappedAcceptInvite",
      "wrappedCreateInvite",
      "wrappedListInvites",
      "wrappedRegisterInvite",
      "wrappedRevokeInvite",
      "wrappedValidateInvite",
    ]);
    const statusOf = async (handler: (req: Request) => Promise<Response>, path: string) =>
      (await handler(new Request(`http://x${path}`, { method: "POST" }))).status;
    expect(await statusOf(handlers.wrappedCreateInvite, "/invites")).toBe(401);
    expect(await statusOf(handlers.wrappedListInvites, "/invites")).toBe(401);
    expect(await statusOf(handlers.wrappedRevokeInvite, `/invites/${TEAM_ID}`)).toBe(401);
    expect(await statusOf(handlers.wrappedAcceptInvite, "/invites/token/accept")).toBe(401);
    expect(await statusOf(handlers.wrappedValidateInvite, "/invites//validate")).toBe(404);
    expect(await statusOf(handlers.wrappedRegisterInvite, "/invites//register")).toBe(404);
  });

  test("a path without an id or token answers 404 before any handler runs", async () => {
    const handlers = handlersWith();
    await expectNotFound(await handlers.wrappedRevokeInvite(new Request("http://x/invites/a/b", { method: "DELETE" })));
    await expectNotFound(await handlers.wrappedValidateInvite(new Request("http://x/invites//validate")));
    await expectNotFound(
      await handlers.wrappedRegisterInvite(new Request("http://x/invites//register", { method: "POST" })),
    );
    await expectNotFound(
      await handlers.wrappedAcceptInvite(new Request("http://x/invites//accept", { method: "POST" })),
    );
    await expectNotFound(await handlers.wrappedListInvites(new Request("http://x/teams//invites")));
  });

  test("/invites lists the caller's own team; /teams/:teamId/invites names the team in the path", async () => {
    const queried: unknown[][] = [];
    const pool = {
      query: async (_sql: string, params: unknown[]) => {
        queried.push(params);
        throw new Error("stop after the first query");
      },
    } as unknown as PgPool;
    const handlers = handlersWith(pool);

    await handlers.wrappedListInvites(new Request("http://x/invites"));
    expect(queried).toEqual([[ctx.userId, TEAM_ID]]);

    // Another team's id from the path reaches the handler, which refuses a non-member.
    const response = await handlers.wrappedListInvites(new Request(`http://x/teams/${OTHER_TEAM_ID}/invites`));
    expect(response.status).toBe(403);
    expect(queried).toHaveLength(1);
  });
});
