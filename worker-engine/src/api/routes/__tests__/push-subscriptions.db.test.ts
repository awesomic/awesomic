import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { getTestPool, isDbReachable, withTx } from "../../../__tests__/setup.ts";
import { createServer } from "../../server.ts";
import { createPushSubscriptionRoutes } from "../push-subscriptions.ts";

const SQL_214 = await Bun.file("src/db/migrations/214-push-subscriptions.sql").text();
const SQL_215 = await Bun.file("src/db/migrations/215-push-subscriptions-hide-preview.sql").text();
const DB_REACHABLE = await isDbReachable();
const keysFor = (marker: number) => ({
  p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, marker)]).toString("base64url"),
  auth: Buffer.alloc(16, marker + 1).toString("base64url"),
});
const ALLOW = { check: async () => null };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function authContext(userId: string, sessionToken: string): AuthContext {
  return {
    userId,
    sessionToken,
    email: "synthetic@example.test",
    name: "Synthetic",
    userRole: "user",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function postBody(endpoint: string, marker: number, hidePreview = false) {
  return { endpoint, keys: keysFor(marker), user_agent: `synthetic-browser-${marker}`, hide_preview: hidePreview };
}

function postRequest(endpoint: string, marker: number, hidePreview = false): Request {
  return new Request("http://test/push-subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(postBody(endpoint, marker, hidePreview)),
  });
}

describe("push subscriptions authenticated HTTP + PostgreSQL lifecycle", () => {
  test.skipIf(!DB_REACHABLE)(
    "rebinds, isolates deletion, caps rows, and cascades sessions and users",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        await client.query("DROP TABLE IF EXISTS push_subscriptions");
        await client.query(SQL_214);
        await client.query(SQL_215);

        const userA = randomUUID();
        const userB = randomUUID();
        const sessionA = randomUUID();
        const sessionB = randomUUID();
        const tokenA = `synthetic-${randomUUID()}`;
        const tokenB = `synthetic-${randomUUID()}`;
        await client.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash'), ($3, $4, 'hash')", [
          userA,
          `${userA}@example.test`,
          userB,
          `${userB}@example.test`,
        ]);
        await client.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3), ($4, $5, $6)", [
          sessionA,
          userA,
          tokenA,
          sessionB,
          userB,
          tokenB,
        ]);

        const routeClient = {
          query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
            if (sql === "BEGIN") return client.query<T>("SAVEPOINT push_subscription_route");
            if (sql === "COMMIT") return client.query<T>("RELEASE SAVEPOINT push_subscription_route");
            if (sql === "ROLLBACK") return client.query<T>("ROLLBACK TO SAVEPOINT push_subscription_route");
            return client.query<T>(sql, params);
          },
          release: () => undefined,
        };
        const pool = {
          query: <T extends QueryResultRow>(sql: string, params?: unknown[]) => client.query<T>(sql, params),
          connect: async () => routeClient,
        };
        const redisCounts = new Map<string, number>();
        const redis = {
          incr: async (key: string) => {
            const count = (redisCounts.get(key) ?? 0) + 1;
            redisCounts.set(key, count);
            return count;
          },
          expire: async () => 1,
          ttl: async () => 60,
        };
        const server = createServer({
          pool: pool as never,
          redis: redis as never,
          eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
          eventStore: { append: async () => {}, getEvents: async () => [] } as never,
          port: 0,
          requireAuth: true,
        });
        const subscription = (endpoint: string, suffix: string, hidePreview = false) => ({
          endpoint,
          keys: keysFor((suffix.split("").reduce((sum, char) => sum + char.charCodeAt(0), 0) % 200) + 1),
          user_agent: `synthetic-browser-${suffix}`,
          hide_preview: hidePreview,
        });
        const request = (method: "POST" | "DELETE", token: string, body: unknown) =>
          fetch(new URL("/push-subscriptions", server.server.url), {
            method,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });

        try {
          const endpoint = "https://fcm.googleapis.com/fcm/send/synthetic-rebind";
          const firstBody = subscription(endpoint, "a", true);
          expect((await request("POST", tokenA, firstBody)).status).toBe(204);
          expect(
            (
              await client.query(
                "SELECT user_id, session_id, p256dh, auth, hide_preview, failure_count FROM push_subscriptions WHERE endpoint = $1",
                [endpoint],
              )
            ).rows,
          ).toEqual([
            expect.objectContaining({
              user_id: userA,
              session_id: sessionA,
              p256dh: firstBody.keys.p256dh,
              auth: firstBody.keys.auth,
              hide_preview: true,
              failure_count: 0,
            }),
          ]);

          await client.query(
            "UPDATE push_subscriptions SET failure_count = 3, last_error = 'synthetic failure' WHERE endpoint = $1",
            [endpoint],
          );
          const secondBody = subscription(endpoint, "b", false);
          expect((await request("POST", tokenB, secondBody)).status).toBe(204);
          expect(
            (
              await client.query(
                "SELECT user_id, session_id, p256dh, auth, hide_preview, failure_count, last_error FROM push_subscriptions WHERE endpoint = $1",
                [endpoint],
              )
            ).rows,
          ).toEqual([
            expect.objectContaining({
              user_id: userB,
              session_id: sessionB,
              p256dh: secondBody.keys.p256dh,
              auth: secondBody.keys.auth,
              hide_preview: false,
              failure_count: 0,
              last_error: null,
            }),
          ]);

          expect((await request("DELETE", tokenA, { endpoint })).status).toBe(204);
          expect(
            (await client.query("SELECT user_id FROM push_subscriptions WHERE endpoint = $1", [endpoint])).rows,
          ).toEqual([{ user_id: userB }]);
          expect((await request("DELETE", tokenB, { endpoint })).status).toBe(204);
          expect(
            (await client.query("SELECT id FROM push_subscriptions WHERE endpoint = $1", [endpoint])).rows,
          ).toEqual([]);

          const oldestEndpoint = "https://fcm.googleapis.com/fcm/send/synthetic-cap-00";
          expect((await request("POST", tokenB, subscription(oldestEndpoint, "cap-00"))).status).toBe(204);
          await client.query(
            "UPDATE push_subscriptions SET created_at = '2020-01-01', last_used_at = '2020-01-01' WHERE endpoint = $1",
            [oldestEndpoint],
          );
          for (let index = 1; index <= 20; index += 1) {
            const suffix = String(index).padStart(2, "0");
            const response = await request(
              "POST",
              tokenB,
              subscription(`https://fcm.googleapis.com/fcm/send/synthetic-cap-${suffix}`, `cap-${suffix}`),
            );
            expect(response.status).toBe(204);
          }
          expect(
            (await client.query("SELECT count(*)::int AS count FROM push_subscriptions WHERE user_id = $1", [userB]))
              .rows,
          ).toEqual([{ count: 20 }]);
          expect(
            (await client.query("SELECT id FROM push_subscriptions WHERE endpoint = $1", [oldestEndpoint])).rows,
          ).toEqual([]);

          await client.query("DELETE FROM sessions WHERE id = $1", [sessionB]);
          expect((await client.query("SELECT id FROM push_subscriptions WHERE user_id = $1", [userB])).rows).toEqual(
            [],
          );

          const replacementSessionA = randomUUID();
          const replacementTokenA = `synthetic-${randomUUID()}`;
          await client.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [
            replacementSessionA,
            userA,
            replacementTokenA,
          ]);
          expect(
            (
              await request(
                "POST",
                replacementTokenA,
                subscription("https://web.push.apple.com/synthetic-user-cascade", "user-cascade"),
              )
            ).status,
          ).toBe(204);
          await client.query("DELETE FROM users WHERE id = $1", [userA]);
          expect((await client.query("SELECT id FROM push_subscriptions WHERE user_id = $1", [userA])).rows).toEqual(
            [],
          );
        } finally {
          await server.stop();
        }
      });
    },
    20_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "serializes session deletion against POST and fails closed when deletion wins",
    async () => {
      const pool = await getTestPool();
      const userId = randomUUID();
      const sessionId = randomUUID();
      const token = `synthetic-${randomUUID()}`;
      const endpoint = "https://fcm.googleapis.com/fcm/send/synthetic-session-race";
      await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
        userId,
        `${userId}@example.test`,
      ]);
      await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [sessionId, userId, token]);
      try {
        let signalLocked!: () => void;
        let releasePost!: () => void;
        const locked = new Promise<void>((resolve) => {
          signalLocked = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        const gatedPool = {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
                const result = await client.query<T>(sql, params);
                if (sql.includes("FOR KEY SHARE")) {
                  signalLocked();
                  await release;
                }
                return result;
              },
              release: () => client.release(),
            };
          },
        };
        const post = createPushSubscriptionRoutes(gatedPool as never, ALLOW).create(
          postRequest(endpoint, 40),
          authContext(userId, token),
        );
        await locked;
        let deleteSettled = false;
        const deletion = pool.query("DELETE FROM sessions WHERE id = $1", [sessionId]).then(() => {
          deleteSettled = true;
        });
        await pause(75);
        expect(deleteSettled).toBe(false);
        releasePost();
        expect((await post).status).toBe(204);
        await deletion;
        expect((await pool.query("SELECT id FROM push_subscriptions WHERE endpoint = $1", [endpoint])).rows).toEqual(
          [],
        );

        const losingSessionId = randomUUID();
        const losingToken = `synthetic-${randomUUID()}`;
        await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [
          losingSessionId,
          userId,
          losingToken,
        ]);
        const deleteClient = await pool.connect();
        await deleteClient.query("BEGIN");
        await deleteClient.query("DELETE FROM sessions WHERE id = $1", [losingSessionId]);
        const losingPost = createPushSubscriptionRoutes(pool, ALLOW).create(
          postRequest("https://web.push.apple.com/synthetic-delete-first", 41),
          authContext(userId, losingToken),
        );
        let postSettled = false;
        void losingPost
          .finally(() => {
            postSettled = true;
          })
          .catch(() => undefined);
        await pause(75);
        expect(postSettled).toBe(false);
        await deleteClient.query("COMMIT");
        deleteClient.release();
        await expect(losingPost).rejects.toMatchObject({ statusCode: 401 });
        expect(
          (
            await pool.query(
              "SELECT id FROM push_subscriptions WHERE endpoint = 'https://web.push.apple.com/synthetic-delete-first'",
            )
          ).rows,
        ).toEqual([]);
      } finally {
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      }
    },
    15_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "keeps the 20-row cap race-safe under the per-user row lock",
    async () => {
      const pool = await getTestPool();
      const userId = randomUUID();
      const sessionId = randomUUID();
      const token = `synthetic-${randomUUID()}`;
      await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
        userId,
        `${userId}@example.test`,
      ]);
      await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [sessionId, userId, token]);
      try {
        for (let index = 0; index < 19; index += 1) {
          const keys = keysFor(index + 1);
          await pool.query(
            `INSERT INTO push_subscriptions
             (user_id, session_id, endpoint, p256dh, auth, created_at, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, $6)`,
            [
              userId,
              sessionId,
              `https://fcm.googleapis.com/fcm/send/synthetic-race-seed-${index}`,
              keys.p256dh,
              keys.auth,
              new Date(Date.UTC(2020, 0, 1, 0, 0, index)),
            ],
          );
        }
        let signalUserLocked!: () => void;
        let releaseFirst!: () => void;
        const userLocked = new Promise<void>((resolve) => {
          signalUserLocked = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        const firstPool = {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
                const result = await client.query<T>(sql, params);
                if (sql.includes("SELECT id FROM users") && sql.includes("FOR UPDATE")) {
                  signalUserLocked();
                  await release;
                }
                return result;
              },
              release: () => client.release(),
            };
          },
        };
        const first = createPushSubscriptionRoutes(firstPool as never, ALLOW).create(
          postRequest("https://fcm.googleapis.com/fcm/send/synthetic-race-new-a", 60),
          authContext(userId, token),
        );
        await userLocked;
        let secondSettled = false;
        const second = createPushSubscriptionRoutes(pool, ALLOW).create(
          postRequest("https://fcm.googleapis.com/fcm/send/synthetic-race-new-b", 61),
          authContext(userId, token),
        );
        void second.finally(() => {
          secondSettled = true;
        });
        await pause(75);
        expect(secondSettled).toBe(false);
        releaseFirst();
        expect((await first).status).toBe(204);
        expect((await second).status).toBe(204);
        expect(
          (await pool.query("SELECT count(*)::int AS count FROM push_subscriptions WHERE user_id = $1", [userId])).rows,
        ).toEqual([{ count: 20 }]);
        expect(
          (
            await pool.query("SELECT id FROM push_subscriptions WHERE endpoint = $1", [
              "https://fcm.googleapis.com/fcm/send/synthetic-race-seed-0",
            ])
          ).rows,
        ).toEqual([]);
      } finally {
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      }
    },
    15_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "keeps concurrent cross-user rebinds coherent and old-owner deletion cannot remove the winner",
    async () => {
      const pool = await getTestPool();
      const userA = randomUUID();
      const userB = randomUUID();
      const sessionA = randomUUID();
      const sessionB = randomUUID();
      const tokenA = `synthetic-${randomUUID()}`;
      const tokenB = `synthetic-${randomUUID()}`;
      await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash'), ($3, $4, 'hash')", [
        userA,
        `${userA}@example.test`,
        userB,
        `${userB}@example.test`,
      ]);
      await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3), ($4, $5, $6)", [
        sessionA,
        userA,
        tokenA,
        sessionB,
        userB,
        tokenB,
      ]);
      const endpoint = "https://fcm.googleapis.com/fcm/send/synthetic-cross-user-race";
      try {
        const routes = createPushSubscriptionRoutes(pool, ALLOW);
        const [a, b] = await Promise.all([
          routes.create(postRequest(endpoint, 70, false), authContext(userA, tokenA)),
          routes.create(postRequest(endpoint, 80, true), authContext(userB, tokenB)),
        ]);
        expect([a.status, b.status]).toEqual([204, 204]);
        const row = (
          await pool.query<{
            user_id: string;
            session_id: string;
            p256dh: string;
            auth: string;
            hide_preview: boolean;
          }>("SELECT user_id, session_id, p256dh, auth, hide_preview FROM push_subscriptions WHERE endpoint = $1", [
            endpoint,
          ])
        ).rows[0];
        expect(row).toBeDefined();
        const coherentA =
          row?.user_id === userA &&
          row.session_id === sessionA &&
          row.p256dh === keysFor(70).p256dh &&
          row.auth === keysFor(70).auth &&
          row.hide_preview === false;
        const coherentB =
          row?.user_id === userB &&
          row.session_id === sessionB &&
          row.p256dh === keysFor(80).p256dh &&
          row.auth === keysFor(80).auth &&
          row.hide_preview === true;
        expect(coherentA || coherentB).toBe(true);

        await routes.create(postRequest(endpoint, 70, false), authContext(userA, tokenA));
        let signalUpdated!: () => void;
        let releaseWinner!: () => void;
        const updated = new Promise<void>((resolve) => {
          signalUpdated = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releaseWinner = resolve;
        });
        const gatedPool = {
          query: pool.query.bind(pool),
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
                const result = await client.query<T>(sql, params);
                if (sql.includes("INSERT INTO push_subscriptions")) {
                  signalUpdated();
                  await release;
                }
                return result;
              },
              release: () => client.release(),
            };
          },
        };
        const winner = createPushSubscriptionRoutes(gatedPool as never, ALLOW).create(
          postRequest(endpoint, 80, true),
          authContext(userB, tokenB),
        );
        await updated;
        let deleteSettled = false;
        const oldOwnerDelete = routes
          .remove(
            new Request("http://test/push-subscriptions", {
              method: "DELETE",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ endpoint }),
            }),
            authContext(userA, tokenA),
          )
          .then((response) => {
            deleteSettled = true;
            return response;
          });
        await pause(75);
        expect(deleteSettled).toBe(false);
        releaseWinner();
        expect((await winner).status).toBe(204);
        expect((await oldOwnerDelete).status).toBe(204);
        expect(
          (
            await pool.query("SELECT user_id, session_id, hide_preview FROM push_subscriptions WHERE endpoint = $1", [
              endpoint,
            ])
          ).rows,
        ).toEqual([{ user_id: userB, session_id: sessionB, hide_preview: true }]);
      } finally {
        await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[userA, userB]]);
      }
    },
    15_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "serializes crossed endpoint rebinds at cap without a deadlock or over-cap owner",
    async () => {
      const pool = await getTestPool();
      const userA = randomUUID();
      const userB = randomUUID();
      const sessionA = randomUUID();
      const sessionB = randomUUID();
      const tokenA = `synthetic-${randomUUID()}`;
      const tokenB = `synthetic-${randomUUID()}`;
      await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash'), ($3, $4, 'hash')", [
        userA,
        `${userA}@example.test`,
        userB,
        `${userB}@example.test`,
      ]);
      await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3), ($4, $5, $6)", [
        sessionA,
        userA,
        tokenA,
        sessionB,
        userB,
        tokenB,
      ]);
      const endpointA = "https://fcm.googleapis.com/fcm/send/synthetic-cross-cap-owner-a";
      const endpointB = "https://fcm.googleapis.com/fcm/send/synthetic-cross-cap-owner-b";
      let releaseFirst: (() => void) | undefined;
      let pendingResponses: Promise<Response>[] = [];
      try {
        for (let index = 0; index < 20; index += 1) {
          const markerA = 90 + index;
          const markerB = 120 + index;
          const keysA = keysFor(markerA);
          const keysB = keysFor(markerB);
          const timestamp = new Date(Date.UTC(2020, 0, 1, 0, 0, index));
          await pool.query(
            `INSERT INTO push_subscriptions
               (user_id, session_id, endpoint, p256dh, auth, created_at, last_used_at)
             VALUES ($1, $2, $3, $4, $5, $6, $6),
                    ($7, $8, $9, $10, $11, $6, $6)`,
            [
              userA,
              sessionA,
              index === 0 ? endpointA : `https://fcm.googleapis.com/fcm/send/synthetic-cross-cap-a-${index}`,
              keysA.p256dh,
              keysA.auth,
              timestamp,
              userB,
              sessionB,
              index === 0 ? endpointB : `https://fcm.googleapis.com/fcm/send/synthetic-cross-cap-b-${index}`,
              keysB.p256dh,
              keysB.auth,
            ],
          );
        }
        const recorder: string[] = [];
        let signalFirstUpsert!: () => void;
        let signalSecondPhase!: (phase: "advisory" | "user" | "upsert") => void;
        const firstUpserted = new Promise<void>((resolve) => {
          signalFirstUpsert = resolve;
        });
        const firstRelease = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        const secondPhase = new Promise<"advisory" | "user" | "upsert">((resolve) => {
          signalSecondPhase = resolve;
        });
        let connectionIndex = 0;
        const gatedPool = {
          query: pool.query.bind(pool),
          connect: async () => {
            connectionIndex += 1;
            const actor = connectionIndex === 1 ? "client1" : "client2";
            const client = await pool.connect();
            return {
              query: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
                if (actor === "client2" && sql.includes("pg_advisory_xact_lock")) {
                  recorder.push("client2:advisory-attempt");
                  signalSecondPhase("advisory");
                }
                if (actor === "client2" && sql.includes("SELECT id FROM users")) {
                  recorder.push("client2:user-row-attempt");
                  signalSecondPhase("user");
                }
                if (actor === "client2" && sql.includes("INSERT INTO push_subscriptions")) {
                  recorder.push("client2:upsert-attempt");
                  signalSecondPhase("upsert");
                }
                const result = await client.query<T>(sql, params);
                if (actor === "client1" && sql.includes("INSERT INTO push_subscriptions")) {
                  recorder.push("client1:upsert-result");
                  signalFirstUpsert();
                  await firstRelease;
                }
                return result;
              },
              release: () => client.release(),
            };
          },
        };
        const routes = createPushSubscriptionRoutes(gatedPool as never, ALLOW);
        const firstResponse = routes.create(postRequest(endpointB, 180, true), authContext(userA, tokenA));
        pendingResponses = [firstResponse];
        await firstUpserted;
        const secondResponse = routes.create(postRequest(endpointA, 181, false), authContext(userB, tokenB));
        pendingResponses.push(secondResponse);
        const observedSecondPhase = await Promise.race([secondPhase, pause(1_000).then(() => "timeout" as const)]);
        expect(observedSecondPhase).toBe("advisory");
        await pause(75);
        expect(recorder).toEqual(["client1:upsert-result", "client2:advisory-attempt"]);
        releaseFirst?.();
        const [responseA, responseB] = await Promise.all([firstResponse, secondResponse]);
        expect([responseA.status, responseB.status]).toEqual([204, 204]);
        expect(
          (
            await pool.query(
              "SELECT endpoint, user_id, hide_preview FROM push_subscriptions WHERE endpoint = ANY($1::text[]) ORDER BY endpoint",
              [[endpointA, endpointB]],
            )
          ).rows,
        ).toEqual(
          [
            { endpoint: endpointA, user_id: userB, hide_preview: false },
            { endpoint: endpointB, user_id: userA, hide_preview: true },
          ].sort((left, right) => left.endpoint.localeCompare(right.endpoint)),
        );
        expect(
          (
            await pool.query<{ user_id: string; count: number }>(
              `SELECT user_id, count(*)::int AS count
                 FROM push_subscriptions
                WHERE user_id = ANY($1::uuid[])
                GROUP BY user_id
                ORDER BY user_id`,
              [[userA, userB]],
            )
          ).rows,
        ).toEqual(
          [
            { user_id: userA, count: 20 },
            { user_id: userB, count: 20 },
          ].sort((left, right) => left.user_id.localeCompare(right.user_id)),
        );
      } finally {
        releaseFirst?.();
        await Promise.allSettled(pendingResponses);
        await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[userA, userB]]);
      }
    },
    15_000,
  );
});
