/**
 * Settings › Account › Devices against a real PostgreSQL: the caller's own sessions, signing one
 * or every other device out, and the device label the session issuer stores. SQL is never mocked.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../../__tests__/setup.ts";
import { createAccountSessionHandlers, SESSION_IS_CURRENT_CODE } from "../account-sessions.ts";
import { createAuthHandlers } from "../auth.ts";

const DB_REACHABLE = await isDbReachable();
const ORIGIN = "https://studio.test";

/** A pool whose transactions are savepoints inside the test's rolled-back transaction. */
function txPool(client: PgClient) {
  const routeClient = {
    query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
      if (sql === "BEGIN") return client.query<T>("SAVEPOINT account_sessions_route");
      if (sql === "COMMIT") return client.query<T>("RELEASE SAVEPOINT account_sessions_route");
      if (sql === "ROLLBACK") return client.query<T>("ROLLBACK TO SAVEPOINT account_sessions_route");
      return client.query<T>(sql, params);
    },
    release: () => undefined,
  };
  return {
    query: <T extends QueryResultRow>(sql: string, params?: unknown[]) => client.query<T>(sql, params),
    connect: async () => routeClient,
  };
}

async function insertSession(
  client: PgClient,
  userId: string,
  opts: { label?: string | null; minutesAgo?: number; expired?: boolean; impersonatedBy?: string } = {},
) {
  const id = randomUUID();
  const token = `synthetic-${randomUUID()}`;
  await client.query(
    `INSERT INTO sessions (id, user_id, token, device_label, created_at, expires_at, impersonated_by_user_id)
     VALUES ($1, $2, $3, $4, now() - ($5::int * INTERVAL '1 minute'),
             CASE WHEN $6 THEN now() - INTERVAL '1 minute' ELSE now() + INTERVAL '30 days' END, $7)`,
    [id, userId, token, opts.label ?? null, opts.minutesAgo ?? 0, opts.expired ?? false, opts.impersonatedBy ?? null],
  );
  return { id, token };
}

async function insertUser(client: PgClient, name: string) {
  const userId = randomUUID();
  const email = `${userId}@example.test`;
  await client.query("INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'hash', $3)", [
    userId,
    email,
    name,
  ]);
  const session = await insertSession(client, userId, { label: "Chrome · macOS", minutesAgo: 5 });
  const ctx: AuthContext = {
    userId,
    email,
    name,
    userRole: "user",
    sessionToken: session.token,
    teamId: null,
    teamName: null,
    teamRole: null,
    impersonatedByUserId: null,
  };
  return { userId, sessionId: session.id, ctx };
}

const call = (handler: AuthHandler, req: Request, ctx: AuthContext) => withErrorHandler((r) => handler(r, ctx))(req);
const list = (client: PgClient, ctx: AuthContext) =>
  call(createAccountSessionHandlers(txPool(client) as never).listSessions, new Request(`${ORIGIN}/auth/sessions`), ctx);
const revoke = (client: PgClient, ctx: AuthContext, id: string) =>
  call(
    createAccountSessionHandlers(txPool(client) as never).revokeSession,
    new Request(`${ORIGIN}/auth/sessions/${id}`, { method: "DELETE" }),
    ctx,
  );
const signOutOthers = (client: PgClient, ctx: AuthContext) =>
  call(
    createAccountSessionHandlers(txPool(client) as never).signOutOtherSessions,
    new Request(`${ORIGIN}/auth/sessions/sign-out-others`, { method: "POST" }),
    ctx,
  );

async function sessionIds(client: PgClient, userId: string): Promise<string[]> {
  const result = await client.query<{ id: string }>("SELECT id FROM sessions WHERE user_id = $1 ORDER BY id", [userId]);
  return result.rows.map((row) => row.id);
}

describe("account sessions (Settings › Account › Devices)", () => {
  test.skipIf(!DB_REACHABLE)(
    "lists only the caller's live, non-impersonation sessions, newest first, marking the current one",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const me = await insertUser(client, "Me");
        const other = await insertUser(client, "Other");
        const admin = await insertUser(client, "Admin");
        const phone = await insertSession(client, me.userId, { label: "Awesomic app · iPhone", minutesAgo: 1 });
        const legacy = await insertSession(client, me.userId, { label: null, minutesAgo: 60 });
        await insertSession(client, me.userId, { label: "Expired", minutesAgo: 2, expired: true });
        await insertSession(client, me.userId, { label: "Admin view", minutesAgo: 0, impersonatedBy: admin.userId });

        const res = await list(client, me.ctx);
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const body = (await res.json()) as { sessions: Array<Record<string, unknown>> };
        expect(body.sessions.map((s) => [s.id, s.device_label, s.current])).toEqual([
          [phone.id, "Awesomic app · iPhone", false],
          [me.sessionId, "Chrome · macOS", true],
          [legacy.id, null, false],
        ]);
        expect(Object.keys(body.sessions[0] ?? {}).sort()).toEqual(["created_at", "current", "device_label", "id"]);
        expect(JSON.stringify(body)).not.toContain("synthetic-");
        expect(body.sessions.map((s) => s.id)).not.toContain(other.sessionId);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "signs one other device out; another user's or an unknown id is 404 and untouched",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const me = await insertUser(client, "Me");
        const other = await insertUser(client, "Other");
        const phone = await insertSession(client, me.userId, { minutesAgo: 1 });

        const foreign = await revoke(client, me.ctx, other.sessionId);
        expect(foreign.status).toBe(404);
        expect(await sessionIds(client, other.userId)).toEqual([other.sessionId]);
        expect((await revoke(client, me.ctx, randomUUID())).status).toBe(404);
        expect((await revoke(client, me.ctx, "not-a-uuid")).status).toBe(404);

        const res = await revoke(client, me.ctx, phone.id);
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(await res.json()).toEqual({ revoked: true });
        expect(await sessionIds(client, me.userId)).toEqual([me.sessionId]);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("refuses to revoke the caller's own session with SESSION_IS_CURRENT", async () => {
    await withTx(await getTestPool(), async (client) => {
      const me = await insertUser(client, "Me");
      const res = await revoke(client, me.ctx, me.sessionId);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: SESSION_IS_CURRENT_CODE });
      expect(await sessionIds(client, me.userId)).toEqual([me.sessionId]);
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "sign out all others leaves only the current session and the admin's impersonation session",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const me = await insertUser(client, "Me");
        const other = await insertUser(client, "Other");
        const admin = await insertUser(client, "Admin");
        await insertSession(client, me.userId, { minutesAgo: 1 });
        await insertSession(client, me.userId, { minutesAgo: 2 });
        const impersonation = await insertSession(client, me.userId, { impersonatedBy: admin.userId });

        const res = await signOutOthers(client, me.ctx);
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(await res.json()).toEqual({ revoked: 2 });
        expect(await sessionIds(client, me.userId)).toEqual([me.sessionId, impersonation.id].sort());
        expect(await sessionIds(client, other.userId)).toEqual([other.sessionId]);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("an impersonated caller is refused on all three routes", async () => {
    await withTx(await getTestPool(), async (client) => {
      const me = await insertUser(client, "Me");
      const admin = await insertUser(client, "Admin");
      const phone = await insertSession(client, me.userId, { minutesAgo: 1 });
      const impersonated: AuthContext = { ...me.ctx, impersonatedByUserId: admin.userId };

      expect((await list(client, impersonated)).status).toBe(403);
      expect((await revoke(client, impersonated, phone.id)).status).toBe(403);
      expect((await signOutOthers(client, impersonated)).status).toBe(403);
      expect((await sessionIds(client, me.userId)).length).toBe(2);
    });
  });

  test.skipIf(!DB_REACHABLE)("the session issuer stores the device label from the User-Agent", async () => {
    await withTx(await getTestPool(), async (client) => {
      const me = await insertUser(client, "Me");
      const auth = createAuthHandlers(txPool(client) as never, {} as never);
      const res = await auth.issueSession(
        new Request(`${ORIGIN}/auth/login`, {
          method: "POST",
          headers: {
            "User-Agent":
              "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
          },
        }),
        me.userId,
      );
      expect(res.status).toBe(200);
      const labels = await client.query<{ device_label: string | null }>(
        "SELECT device_label FROM sessions WHERE user_id = $1 AND id <> $2",
        [me.userId, me.sessionId],
      );
      expect(labels.rows).toEqual([{ device_label: "Safari · iPhone" }]);
    });
  });
});
