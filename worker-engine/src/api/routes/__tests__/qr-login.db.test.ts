/**
 * QR sign-in flows against a real PostgreSQL (users, sessions, and the real
 * password-login session issuer) with a small in-memory Redis — Redis is the
 * external seam here, so it stays a fake; SQL is never mocked.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../../__tests__/setup.ts";
import { createAuthHandlers } from "../auth.ts";
import {
  createQrLoginHandlers,
  QR_LOGIN_OFFER_LIMIT,
  QR_LOGIN_REQUEST_LIMIT,
  QR_POLL_SECRET_HEADER,
} from "../qr-login.ts";

const DB_REACHABLE = await isDbReachable();
const ORIGIN = "https://studio.test";
const PREFIX = `qr:${ORIGIN}:`;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/** In-memory Redis: the commands the QR routes and the fixed-window rate limiter use, with PX/EX expiry. */
function fakeRedis(clock: { now: number }) {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= clock.now) store.delete(key);
    return store.get(key) ?? null;
  };
  return {
    store,
    async set(key: string, value: string, mode: "PX", ms: number, condition?: "NX") {
      expect(mode).toBe("PX");
      if (condition === "NX" && live(key)) return null;
      store.set(key, { value, expiresAt: clock.now + ms });
      return "OK";
    },
    async get(key: string) {
      return live(key)?.value ?? null;
    },
    async getdel(key: string) {
      const value = live(key)?.value ?? null;
      store.delete(key);
      return value;
    },
    async del(...keys: string[]) {
      let n = 0;
      for (const key of keys) if (store.delete(key)) n += 1;
      return n;
    },
    async incr(key: string) {
      const next = Number(live(key)?.value ?? "0") + 1;
      store.set(key, { value: String(next), expiresAt: store.get(key)?.expiresAt ?? null });
      return next;
    },
    async expire(key: string, seconds: number, flag?: "NX") {
      const entry = live(key);
      if (!entry || (flag === "NX" && entry.expiresAt !== null)) return 0;
      entry.expiresAt = clock.now + seconds * 1000;
      return 1;
    },
    async ttl(key: string) {
      const entry = live(key);
      if (!entry) return -2;
      return entry.expiresAt === null ? -1 : Math.ceil((entry.expiresAt - clock.now) / 1000);
    },
  };
}

/** A pool whose transactions are savepoints inside the test's rolled-back transaction. */
function txPool(client: PgClient) {
  const routeClient = {
    query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
      if (sql === "BEGIN") return client.query<T>("SAVEPOINT qr_login_route");
      if (sql === "COMMIT") return client.query<T>("RELEASE SAVEPOINT qr_login_route");
      if (sql === "ROLLBACK") return client.query<T>("ROLLBACK TO SAVEPOINT qr_login_route");
      return client.query<T>(sql, params);
    },
    release: () => undefined,
  };
  return {
    query: <T extends QueryResultRow>(sql: string, params?: unknown[]) => client.query<T>(sql, params),
    connect: async () => routeClient,
  };
}

async function insertUser(client: PgClient, name: string) {
  const userId = randomUUID();
  const email = `${userId}@example.test`;
  const token = `synthetic-${randomUUID()}`;
  const sessionId = randomUUID();
  await client.query("INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'hash', $3)", [
    userId,
    email,
    name,
  ]);
  await client.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [sessionId, userId, token]);
  const ctx: AuthContext = {
    userId,
    email,
    name,
    userRole: "user",
    sessionToken: token,
    teamId: null,
    teamName: null,
    teamRole: null,
    impersonatedByUserId: null,
  };
  return { userId, email, sessionId, ctx };
}

function setup(client: PgClient) {
  const clock = { now: Date.now() };
  const redis = fakeRedis(clock);
  const tx = txPool(client);
  // `failNextQuery` stands in for a database blip on the next query.
  const db = { failNextQuery: false };
  const pool = {
    ...tx,
    query: (...args: Parameters<typeof tx.query>) => {
      if (db.failNextQuery) {
        db.failNextQuery = false;
        return Promise.reject(new Error("connection reset"));
      }
      return tx.query(...args);
    },
  };
  const auth = createAuthHandlers(pool as never, redis as never);
  const qr = createQrLoginHandlers({
    pool: pool as never,
    redis: redis as never,
    appOrigin: `${ORIGIN}/`,
    issueSession: auth.issueSession,
    now: () => clock.now,
  });
  return { clock, db, redis, qr };
}

const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { headers });

type Qr = ReturnType<typeof setup>["qr"];

async function startRequest(qr: Qr) {
  const res = await qr.createRequest(post("/auth/qr/requests"));
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    request_id: string;
    poll_secret: string;
    code: string;
    number: number;
    expires_at: string;
  };
  return body;
}

const status = async (qr: Qr, requestId: string, pollSecret: string) =>
  (await (
    await qr.getRequestStatus(get(`/auth/qr/requests/${requestId}`, { [QR_POLL_SECRET_HEADER]: pollSecret }))
  ).json()) as {
    status: string;
    account?: { email: string; name: string };
  };
const complete = (qr: Qr, requestId: string, pollSecret: string) =>
  qr.completeRequest(post(`/auth/qr/requests/${requestId}/complete`, { poll_secret: pollSecret }));
const decide = (qr: Qr, ctx: AuthContext, code: string, number: number | null) =>
  qr.decideApproval(post("/auth/qr/approvals", { code, number }), ctx);

async function sessionCount(client: PgClient, userId: string): Promise<number> {
  const result = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM sessions WHERE user_id = $1", [
    userId,
  ]);
  return result.rows[0]?.n ?? 0;
}

const otherNumber = (n: number) => (n === 99 ? 10 : n + 1);

describe("QR sign-in (request shown by the new device)", () => {
  test.skipIf(!DB_REACHABLE)(
    "scan → approve with the number → complete issues the password-login session once",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { redis, qr } = setup(client);
        const approver = await insertUser(client, "Approver");
        const request = await startRequest(qr);
        expect(request.number).toBeGreaterThanOrEqual(10);

        const inspect = await qr.inspectApproval(
          post("/auth/qr/approvals/inspect", { code: request.code }),
          approver.ctx,
        );
        expect(await inspect.json()).toMatchObject({ device_label: "Chrome · macOS" });
        // Nothing names the account before approval.
        expect(await status(qr, request.request_id, request.poll_secret)).toEqual({ status: "pending" });

        const approved = await decide(qr, approver.ctx, request.code, request.number);
        expect(await approved.json()).toEqual({ status: "approved" });
        // Approved: the waiting device learns whose account it is, and no session exists yet.
        const before = await sessionCount(client, approver.userId);
        expect(await status(qr, request.request_id, request.poll_secret)).toEqual({
          status: "approved",
          account: { email: approver.email, name: "Approver" },
        });
        expect(await sessionCount(client, approver.userId)).toBe(before);

        const done = await complete(qr, request.request_id, request.poll_secret);
        expect(done.status).toBe(200);
        const session = (await done.json()) as { token: string; user: { id: string; email: string } };
        expect(session.user).toMatchObject({ id: approver.userId, email: approver.email });
        expect(typeof session.token).toBe("string");
        expect(await sessionCount(client, approver.userId)).toBe(before + 1);
        const signIns = await client.query<{ method: string }>("SELECT method FROM user_sign_ins WHERE user_id = $1", [
          approver.userId,
        ]);
        expect(signIns.rows).toEqual([{ method: "qr_login" }]);

        // Single complete.
        await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 404 });
        expect(await sessionCount(client, approver.userId)).toBe(before + 1);

        // Every key is namespaced by the app origin, and no raw secret was stored.
        for (const [key, entry] of redis.store) {
          expect(key.startsWith(PREFIX)).toBe(true);
          for (const secret of [request.code, request.poll_secret]) {
            expect(key.includes(secret) || entry.value.includes(secret)).toBe(false);
          }
        }
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("an approve code works once", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const request = await startRequest(qr);
      await decide(qr, approver.ctx, request.code, request.number);
      await expect(decide(qr, approver.ctx, request.code, request.number)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  test.skipIf(!DB_REACHABLE)("a wrong poll secret gets the same 404 as an unknown request", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const request = await startRequest(qr);
      const wrong = await qr
        .getRequestStatus(get(`/auth/qr/requests/${request.request_id}`, { [QR_POLL_SECRET_HEADER]: "nope" }))
        .catch((error: unknown) => error);
      const unknown = await qr
        .getRequestStatus(get(`/auth/qr/requests/${randomUUID()}`, { [QR_POLL_SECRET_HEADER]: request.poll_secret }))
        .catch((error: unknown) => error);
      expect(wrong).toMatchObject({ statusCode: 404 });
      expect((wrong as Error).message).toBe((unknown as Error).message);
      await expect(complete(qr, request.request_id, "nope")).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  test.skipIf(!DB_REACHABLE)("a wrong number denies the request for good — one try", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const request = await startRequest(qr);
      const denied = await decide(qr, approver.ctx, request.code, otherNumber(request.number));
      expect(await denied.json()).toEqual({ status: "denied" });
      expect(await status(qr, request.request_id, request.poll_secret)).toMatchObject({ status: "denied" });
      await expect(decide(qr, approver.ctx, request.code, request.number)).rejects.toMatchObject({ statusCode: 404 });
      await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  test.skipIf(!DB_REACHABLE)("Deny (number null) denies", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const request = await startRequest(qr);
      expect(await (await decide(qr, approver.ctx, request.code, null)).json()).toEqual({ status: "denied" });
      await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  test.skipIf(!DB_REACHABLE)("signing the approving device out before complete cancels the sign-in", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const request = await startRequest(qr);
      await decide(qr, approver.ctx, request.code, request.number);
      await client.query("DELETE FROM sessions WHERE id = $1", [approver.sessionId]);

      await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({
        statusCode: 410,
        code: "QR_LOGIN_APPROVER_SIGNED_OUT",
      });
      expect(await sessionCount(client, approver.userId)).toBe(0);
      await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  test.skipIf(!DB_REACHABLE)("a database blip while completing leaves the approval usable for a retry", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { db, qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const request = await startRequest(qr);
      await decide(qr, approver.ctx, request.code, request.number);

      db.failNextQuery = true;
      await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toThrow("connection reset");
      const res = await complete(qr, request.request_id, request.poll_secret);
      expect(res.status).toBe(200);
      await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  test.skipIf(!DB_REACHABLE)("an expired request is gone", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { clock, qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const request = await startRequest(qr);
      clock.now += 121_000;
      await expect(decide(qr, approver.ctx, request.code, request.number)).rejects.toMatchObject({ statusCode: 404 });
      await expect(status(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  test.skipIf(!DB_REACHABLE)("an impersonated session cannot approve or offer", async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const approver = await insertUser(client, "Approver");
      const admin = await insertUser(client, "Admin");
      const ctx = { ...approver.ctx, impersonatedByUserId: admin.userId };
      const request = await startRequest(qr);
      await expect(
        qr.inspectApproval(post("/auth/qr/approvals/inspect", { code: request.code }), ctx),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(decide(qr, ctx, request.code, request.number)).rejects.toMatchObject({ statusCode: 403 });
      await expect(qr.createOffer(post("/auth/qr/offers"), ctx)).rejects.toMatchObject({ statusCode: 403 });
      await expect(qr.getOfferStatus(get(`/auth/qr/offers/${randomUUID()}`), ctx)).rejects.toMatchObject({
        statusCode: 403,
      });
      // The request is untouched: a real approver can still act on it.
      expect(await (await decide(qr, approver.ctx, request.code, request.number)).json()).toEqual({
        status: "approved",
      });
    });
  });
});

describe("QR sign-in (offer shown by the signed-in device)", () => {
  async function startOffer(qr: Qr, ctx: AuthContext) {
    const res = await qr.createOffer(post("/auth/qr/offers"), ctx);
    expect(res.status).toBe(201);
    return (await res.json()) as { offer_id: string; code: string; expires_at: string };
  }
  async function claim(qr: Qr, code: string) {
    const res = await qr.claimOffer(post("/auth/qr/requests/claim", { code }));
    expect(res.status).toBe(201);
    return (await res.json()) as { request_id: string; poll_secret: string; number: number; expires_at: string };
  }
  const offerStatus = async (qr: Qr, ctx: AuthContext, offerId: string) =>
    (await (await qr.getOfferStatus(get(`/auth/qr/offers/${offerId}`), ctx)).json()) as {
      status: string;
      device_label?: string;
      approve_code?: string;
    };

  test.skipIf(!DB_REACHABLE)(
    "offer → claim → owner status → approve → complete signs the new device in as the owner",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { redis, qr } = setup(client);
        const owner = await insertUser(client, "Owner Person");
        const offer = await startOffer(qr, owner.ctx);
        expect(await offerStatus(qr, owner.ctx, offer.offer_id)).toEqual({ status: "waiting" });

        const inspected = await qr.inspectOffer(post("/auth/qr/offers/inspect", { code: offer.code }));
        expect(await inspected.json()).toEqual({ email: owner.email, name: "Owner Person" });

        const request = await claim(qr, offer.code);
        // Single claim.
        await expect(qr.claimOffer(post("/auth/qr/requests/claim", { code: offer.code }))).rejects.toMatchObject({
          statusCode: 404,
        });

        const claimed = await offerStatus(qr, owner.ctx, offer.offer_id);
        expect(claimed).toMatchObject({ status: "claimed", device_label: "Chrome · macOS" });
        const approveCode = claimed.approve_code as string;
        expect(approveCode).toMatch(/^[A-Za-z0-9_-]{43}$/);

        const inspect = await qr.inspectApproval(post("/auth/qr/approvals/inspect", { code: approveCode }), owner.ctx);
        expect(inspect.status).toBe(200);
        expect(await (await decide(qr, owner.ctx, approveCode, request.number)).json()).toEqual({ status: "approved" });

        const done = await complete(qr, request.request_id, request.poll_secret);
        expect(((await done.json()) as { user: { id: string } }).user.id).toBe(owner.userId);

        for (const [key, entry] of redis.store) {
          expect(key.startsWith(PREFIX)).toBe(true);
          for (const secret of [offer.code, request.poll_secret, approveCode]) {
            expect(key.includes(secret) || entry.value.includes(secret)).toBe(false);
          }
        }
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "the owner gets the approve code once, so two tabs never hold two live codes",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { qr } = setup(client);
        const owner = await insertUser(client, "Owner");
        const offer = await startOffer(qr, owner.ctx);
        const request = await claim(qr, offer.code);
        const first = await offerStatus(qr, owner.ctx, offer.offer_id);
        const second = await offerStatus(qr, owner.ctx, offer.offer_id);
        expect(typeof first.approve_code).toBe("string");
        expect(second).toEqual({ status: "claimed", device_label: first.device_label });
        const approved = await decide(qr, owner.ctx, first.approve_code as string, request.number);
        expect(await approved.json()).toEqual({ status: "approved" });
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "another account holding the approve code is refused and the request dies (fail closed)",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { qr } = setup(client);
        const owner = await insertUser(client, "Owner");
        const stranger = await insertUser(client, "Stranger");
        const offer = await startOffer(qr, owner.ctx);
        const request = await claim(qr, offer.code);
        const approveCode = (await offerStatus(qr, owner.ctx, offer.offer_id)).approve_code as string;

        // A stranger never sees the owner's offer.
        expect(await offerStatus(qr, stranger.ctx, offer.offer_id)).toEqual({ status: "expired" });
        await expect(
          qr.inspectApproval(post("/auth/qr/approvals/inspect", { code: approveCode }), stranger.ctx),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(decide(qr, stranger.ctx, approveCode, request.number)).rejects.toMatchObject({ statusCode: 403 });

        expect(await status(qr, request.request_id, request.poll_secret)).toMatchObject({ status: "denied" });
        await expect(decide(qr, owner.ctx, approveCode, request.number)).rejects.toMatchObject({ statusCode: 404 });
        await expect(complete(qr, request.request_id, request.poll_secret)).rejects.toMatchObject({ statusCode: 409 });
      });
    },
  );

  test.skipIf(!DB_REACHABLE)(`limits offers to ${QR_LOGIN_OFFER_LIMIT} per window per user`, async () => {
    await withTx(await getTestPool(), async (client) => {
      const { qr } = setup(client);
      const owner = await insertUser(client, "Owner");
      for (let i = 0; i < QR_LOGIN_OFFER_LIMIT; i += 1) await startOffer(qr, owner.ctx);
      const limited = await qr.createOffer(post("/auth/qr/offers"), owner.ctx);
      expect(limited.status).toBe(429);
    });
  });

  test.skipIf(!DB_REACHABLE)(
    `limits public request starts to ${QR_LOGIN_REQUEST_LIMIT} per window per client IP`,
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { redis, qr } = setup(client);
        const owner = await insertUser(client, "Owner");
        const offer = await startOffer(qr, owner.ctx);
        const fromA = { "X-Forwarded-For": "203.0.113.7" };
        for (let i = 0; i < QR_LOGIN_REQUEST_LIMIT; i += 1) {
          expect((await qr.createRequest(post("/auth/qr/requests", undefined, fromA))).status).toBe(201);
        }
        const limited = await qr.createRequest(post("/auth/qr/requests", undefined, fromA));
        expect(limited.status).toBe(429);
        expect(await limited.json()).toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });

        // The claim route shares the bucket, and a limited claim does not consume the offer code.
        expect((await qr.claimOffer(post("/auth/qr/requests/claim", { code: offer.code }, fromA))).status).toBe(429);
        const fromB = { "X-Forwarded-For": "198.51.100.9" };
        expect((await qr.claimOffer(post("/auth/qr/requests/claim", { code: offer.code }, fromB))).status).toBe(201);
        expect((await qr.createRequest(post("/auth/qr/requests", undefined, fromB))).status).toBe(201);
        expect(redis.store.has(`${PREFIX}req-rate:203.0.113.7`)).toBe(true);
      });
    },
  );
});
