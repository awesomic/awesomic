import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createPushSubscriptionRoutes } from "@/api/routes/push-subscriptions.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadWebPushConfigFromEnv } from "../web-push-config.ts";
import { createWebPushDeliveryStore, type PushSubscriptionSnapshot } from "../web-push-delivery-store.ts";
import { createWebPushSender } from "../web-push-sender.ts";

const DB_REACHABLE = await isDbReachable();
const UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx" + "aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg"; // gitleaks:allow — published RFC 8291 test vector
const VAPID_PUBLIC = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZI" + "IgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"; // gitleaks:allow — published RFC 8291 test vector
const VAPID_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"; // gitleaks:allow — published RFC 8291 test vector
const ALLOW = { check: async () => null };
let pool: PgPool;
const cleanupTasks: string[] = [];
const cleanupUsers: string[] = [];

async function fixture(subscriptionCount = 1): Promise<{
  userId: string;
  taskId: string;
  subscriptions: PushSubscriptionSnapshot[];
}> {
  const userId = randomUUID();
  const taskId = randomUUID();
  cleanupTasks.push(taskId);
  cleanupUsers.push(userId);
  await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
    userId,
    `${userId}@example.test`,
  ]);
  await pool.query("INSERT INTO tasks (id, title, created_by) VALUES ($1, 'push store test', $2)", [taskId, userId]);
  const subscriptions: PushSubscriptionSnapshot[] = [];
  for (let index = 0; index < subscriptionCount; index += 1) {
    const id = randomUUID();
    const sessionId = randomUUID();
    const endpoint = `https://fcm.googleapis.com/fake-${randomUUID()}`;
    await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [
      sessionId,
      userId,
      `token-${sessionId}`,
    ]);
    await pool.query(
      `INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, userId, sessionId, endpoint, UA_PUBLIC, AUTH],
    );
    subscriptions.push({ id, userId, sessionId, endpoint, p256dh: UA_PUBLIC, auth: AUTH, hidePreview: false });
  }
  return { userId, taskId, subscriptions };
}

function reserveInput(
  fixtureValue: Awaited<ReturnType<typeof fixture>>,
  subscription: PushSubscriptionSnapshot,
  transitionKey: string = randomUUID(),
) {
  return {
    userId: fixtureValue.userId,
    taskId: fixtureValue.taskId,
    event: "finished" as const,
    transitionKey,
    endpointHash: Buffer.from(randomUUID().replaceAll("-", "").repeat(2)).toString("hex").slice(0, 64),
    subscription,
    now: new Date("2026-08-11T05:00:00.000Z"),
  };
}

function firstSubscription(value: Awaited<ReturnType<typeof fixture>>): PushSubscriptionSnapshot {
  const subscription = value.subscriptions[0];
  if (!subscription) throw new Error("expected a subscription fixture");
  return subscription;
}

function authContext(userId: string, sessionToken: string): AuthContext {
  return {
    userId,
    sessionToken,
    email: `${userId}@example.test`,
    name: "Push store test",
    userRole: "user",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

describe.skipIf(!DB_REACHABLE)("Web Push delivery store — real PostgreSQL", () => {
  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (!pool) return;
    if (cleanupTasks.length > 0) await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [cleanupTasks]);
    if (cleanupUsers.length > 0) await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [cleanupUsers]);
  });

  test("serializes concurrent settlement admission, deduplicates, and counts one settlement rather than endpoints", async () => {
    const value = await fixture(3);
    const store = createWebPushDeliveryStore(pool);
    const results = await Promise.all(
      ["one", "two", "three"].map((transitionKey) =>
        store.admitSettlement({
          userId: value.userId,
          taskId: value.taskId,
          event: "finished",
          transitionKey,
          maxPerUserPerHour: 2,
          now: new Date("2026-08-11T05:00:00.000Z"),
        }),
      ),
    );
    expect(results.filter((result) => result.kind === "admitted")).toHaveLength(2);
    expect(results.filter((result) => result.kind === "suppressed_rate")).toHaveLength(1);
    const rows = await pool.query<{ outcome: string; endpoint_hash: string | null }>(
      "SELECT outcome, endpoint_hash FROM push_deliveries WHERE user_id = $1 ORDER BY outcome",
      [value.userId],
    );
    expect(rows.rows.filter((row) => row.outcome === "attempting")).toHaveLength(2);
    expect(rows.rows).toContainEqual({ outcome: "suppressed_rate", endpoint_hash: null });
    await expect(
      store.admitSettlement({
        userId: value.userId,
        taskId: value.taskId,
        event: "finished",
        transitionKey: "one",
        maxPerUserPerHour: 2,
        now: new Date("2026-08-11T05:00:00.000Z"),
      }),
    ).resolves.toEqual({ kind: "duplicate" });
  });

  test("mention and settlement pushes keep separate hourly caps", async () => {
    const value = await fixture();
    const store = createWebPushDeliveryStore(pool);
    const now = new Date("2026-08-11T05:00:00.000Z");
    const admit = (event: "finished" | "failed" | "mention", transitionKey: string) =>
      store.admitSettlement({
        userId: value.userId,
        taskId: value.taskId,
        event,
        transitionKey,
        maxPerUserPerHour: 2,
        now,
      });

    // Settlements fill their cap (any settlement event counts toward it)...
    expect(await admit("finished", "settle-1")).toEqual({ kind: "admitted" });
    expect(await admit("failed", "settle-2")).toEqual({ kind: "admitted" });
    expect(await admit("finished", "settle-3")).toEqual({ kind: "suppressed_rate" });
    // ...and mentions still get their own full cap.
    expect(await admit("mention", "mention:1")).toEqual({ kind: "admitted" });
    expect(await admit("mention", "mention:2")).toEqual({ kind: "admitted" });
    expect(await admit("mention", "mention:3")).toEqual({ kind: "suppressed_rate" });
  });

  test("a mention burst does not consume the settlement hourly cap", async () => {
    const value = await fixture();
    const store = createWebPushDeliveryStore(pool);
    const now = new Date("2026-08-11T05:00:00.000Z");
    const admit = (event: "finished" | "mention", transitionKey: string) =>
      store.admitSettlement({
        userId: value.userId,
        taskId: value.taskId,
        event,
        transitionKey,
        maxPerUserPerHour: 1,
        now,
      });

    expect(await admit("mention", "mention:a")).toEqual({ kind: "admitted" });
    expect(await admit("mention", "mention:b")).toEqual({ kind: "suppressed_rate" });
    expect(await admit("finished", "settle-a")).toEqual({ kind: "admitted" });
    expect(await admit("finished", "settle-b")).toEqual({ kind: "suppressed_rate" });
  });

  test("allows duplicate suppression decisions and requires exactly one settlement admission", async () => {
    const value = await fixture();
    const store = createWebPushDeliveryStore(pool);
    const decision = {
      userId: value.userId,
      taskId: value.taskId,
      event: "finished" as const,
      transitionKey: "suppressed",
      outcome: "suppressed_prefs" as const,
    };
    await expect(store.recordDecision(decision)).resolves.toBeUndefined();
    await expect(store.recordDecision(decision)).resolves.toBeUndefined();
    await expect(
      store.settleSettlement({
        userId: value.userId,
        taskId: value.taskId,
        event: "finished",
        transitionKey: "missing",
        outcome: "sent",
        now: new Date(),
      }),
    ).rejects.toThrow("Push settlement completion did not update exactly one admission");
  });

  test("unique reservation blocks duplicates and a crash after Tx1 remains attempting", async () => {
    const value = await fixture();
    const store = createWebPushDeliveryStore(pool);
    const input = reserveInput(value, firstSubscription(value), "same-transition");
    const [first, second] = await Promise.all([store.reserveAttempt(input), store.reserveAttempt(input)]);
    expect([first.kind, second.kind].sort()).toEqual(["duplicate", "reserved"]);
    expect((await store.reserveAttempt(input)).kind).toBe("duplicate");
    const rows = await pool.query<{ outcome: string }>(
      "SELECT outcome FROM push_deliveries WHERE task_id = $1 AND transition_key = $2",
      [value.taskId, input.transitionKey],
    );
    expect(rows.rows).toEqual([{ outcome: "attempting" }]);
  });

  test("L2 rebind/preference POST, logout, and DELETE between Tx1/Tx2 cannot touch replacements", async () => {
    const subscriptionRoutes = createPushSubscriptionRoutes(pool, ALLOW);
    for (const mutation of ["rebind", "preference", "logout", "delete"] as const) {
      const value = await fixture();
      const subscription = firstSubscription(value);
      const store = createWebPushDeliveryStore(pool);
      const reserved = await store.reserveAttempt(reserveInput(value, subscription));
      if (reserved.kind !== "reserved") throw new Error(`expected reservation, got ${reserved.kind}`);

      if (mutation === "rebind") {
        const replacementUserId = randomUUID();
        const replacementSessionId = randomUUID();
        const replacementToken = `token-${replacementSessionId}`;
        cleanupUsers.push(replacementUserId);
        await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
          replacementUserId,
          `${replacementUserId}@example.test`,
        ]);
        await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [
          replacementSessionId,
          replacementUserId,
          replacementToken,
        ]);
        const response = await subscriptionRoutes.create(
          new Request("http://test/push-subscriptions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              endpoint: subscription.endpoint,
              keys: {
                p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 9)]).toString("base64url"),
                auth: Buffer.alloc(16, 10).toString("base64url"),
              },
              hide_preview: true,
            }),
          }),
          authContext(replacementUserId, replacementToken),
        );
        expect(response.status).toBe(204);
      } else if (mutation === "preference") {
        const response = await subscriptionRoutes.create(
          new Request("http://test/push-subscriptions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              endpoint: subscription.endpoint,
              keys: { p256dh: subscription.p256dh, auth: subscription.auth },
              hide_preview: true,
            }),
          }),
          authContext(value.userId, `token-${subscription.sessionId}`),
        );
        expect(response.status).toBe(204);
      } else if (mutation === "logout") {
        await pool.query("DELETE FROM sessions WHERE id = $1", [subscription.sessionId]);
      } else {
        const response = await subscriptionRoutes.remove(
          new Request("http://test/push-subscriptions", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: subscription.endpoint }),
          }),
          authContext(value.userId, `token-${subscription.sessionId}`),
        );
        expect(response.status).toBe(204);
      }

      let fetches = 0;
      const result = await store.executeReservedAttempt(reserved.reservation, async () => {
        fetches += 1;
        return { kind: "http", status: 201 };
      });
      expect(result).toEqual({ outcome: "failed", statusCode: null, errorCategory: "subscription_changed" });
      expect(fetches).toBe(0);
      if (mutation === "rebind") {
        const replacement = await pool.query<{
          endpoint: string;
          failure_count: number;
          last_error: string | null;
          hide_preview: boolean;
        }>("SELECT endpoint, failure_count, last_error, hide_preview FROM push_subscriptions WHERE id = $1", [
          subscription.id,
        ]);
        expect(replacement.rows[0]).toEqual({
          endpoint: subscription.endpoint,
          failure_count: 0,
          last_error: null,
          hide_preview: true,
        });
      } else if (mutation === "preference") {
        expect(
          (
            await pool.query<{ hide_preview: boolean; failure_count: number }>(
              "SELECT hide_preview, failure_count FROM push_subscriptions WHERE id = $1",
              [subscription.id],
            )
          ).rows,
        ).toEqual([{ hide_preview: true, failure_count: 0 }]);
      }
    }
  });

  test("a crash after external acceptance rolls Tx2 back and permanently blocks retry", async () => {
    const value = await fixture();
    let accepted = 0;
    const store = createWebPushDeliveryStore(pool, {
      beforeTerminalWrite: () => {
        throw new Error("simulated crash after acceptance");
      },
    });
    const input = reserveInput(value, firstSubscription(value));
    const reserved = await store.reserveAttempt(input);
    if (reserved.kind !== "reserved") throw new Error(`expected reservation, got ${reserved.kind}`);
    await expect(
      store.executeReservedAttempt(reserved.reservation, async () => {
        accepted += 1;
        return { kind: "http", status: 201 };
      }),
    ).rejects.toThrow("simulated crash after acceptance");
    expect(accepted).toBe(1);
    expect((await store.reserveAttempt(input)).kind).toBe("duplicate");
    expect(
      (
        await pool.query<{ outcome: string }>("SELECT outcome FROM push_deliveries WHERE id = $1", [
          reserved.reservation.deliveryId,
        ])
      ).rows,
    ).toEqual([{ outcome: "attempting" }]);
  });

  test("a transaction failure after terminal ledger mutation rolls back the false terminal outcome", async () => {
    const value = await fixture();
    const store = createWebPushDeliveryStore(pool, {
      afterLedgerWrite: () => {
        throw new Error("simulated subscription mutation failure");
      },
    });
    const input = reserveInput(value, firstSubscription(value));
    const reserved = await store.reserveAttempt(input);
    if (reserved.kind !== "reserved") throw new Error(`expected reservation, got ${reserved.kind}`);
    await expect(
      store.executeReservedAttempt(reserved.reservation, async () => ({ kind: "http", status: 204 })),
    ).rejects.toThrow("simulated subscription mutation failure");
    expect(
      (
        await pool.query<{ outcome: string }>("SELECT outcome FROM push_deliveries WHERE id = $1", [
          reserved.reservation.deliveryId,
        ])
      ).rows,
    ).toEqual([{ outcome: "attempting" }]);
    expect((await store.reserveAttempt(input)).kind).toBe("duplicate");
  });

  test("settles HTTP/network outcomes and mutates only the locked exact subscription", async () => {
    for (const transport of [
      { kind: "http" as const, status: 204 },
      { kind: "http" as const, status: 301 },
      { kind: "http" as const, status: 400 },
      { kind: "http" as const, status: 401 },
      { kind: "http" as const, status: 403 },
      { kind: "http" as const, status: 404 },
      { kind: "http" as const, status: 410 },
      { kind: "http" as const, status: 413 },
      { kind: "http" as const, status: 429 },
      { kind: "http" as const, status: 500 },
      { kind: "http" as const, status: 503 },
      { kind: "network" as const, category: "timeout" as const },
      { kind: "network" as const, category: "network_error" as const },
    ]) {
      const value = await fixture();
      const subscription = firstSubscription(value);
      const store = createWebPushDeliveryStore(pool);
      await pool.query(
        "UPDATE push_subscriptions SET failure_count = 2, last_error = 'old_fixed_error' WHERE id = $1",
        [subscription.id],
      );
      const reserved = await store.reserveAttempt(reserveInput(value, subscription));
      if (reserved.kind !== "reserved") throw new Error(`expected reservation, got ${reserved.kind}`);
      const result = await store.executeReservedAttempt(reserved.reservation, async () => transport);
      if (transport.kind === "http" && transport.status === 204) expect(result.outcome).toBe("sent");
      else if (transport.kind === "http" && (transport.status === 404 || transport.status === 410)) {
        expect(result.outcome).toBe("expired");
      } else expect(result.outcome).toBe("failed");
      const row = await pool.query("SELECT outcome, status_code, error_category FROM push_deliveries WHERE id = $1", [
        reserved.reservation.deliveryId,
      ]);
      expect(row.rows[0]).toEqual({
        outcome: result.outcome,
        status_code: result.statusCode,
        error_category: result.errorCategory,
      });
      const persistedText = JSON.stringify(row.rows[0]);
      expect(persistedText).not.toContain(subscription.endpoint);
      expect(persistedText).not.toContain(subscription.p256dh);
      expect(persistedText).not.toContain(subscription.auth);

      const subscriptionRow = await pool.query<{
        failure_count: number;
        last_error: string | null;
        last_success_at: Date | null;
      }>("SELECT failure_count, last_error, last_success_at FROM push_subscriptions WHERE id = $1", [subscription.id]);
      if (result.outcome === "sent") {
        expect(subscriptionRow.rows[0]).toEqual({
          failure_count: 0,
          last_error: null,
          last_success_at: expect.any(Date),
        });
      } else if (result.outcome === "expired") {
        expect(subscriptionRow.rows).toEqual([]);
      } else {
        expect(subscriptionRow.rows[0]).toEqual({
          failure_count: 3,
          last_error: result.errorCategory,
          last_success_at: null,
        });
      }
    }
  });

  test("runs the connected sender slice with real reservation/settlement and an injected local transport", async () => {
    const value = await fixture();
    const subscription = firstSubscription(value);
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const sender = createWebPushSender({
      config: loadWebPushConfigFromEnv({
        PUSH_NOTIFICATIONS_ENABLED: "true",
        VAPID_PUBLIC_KEY: VAPID_PUBLIC,
        VAPID_PRIVATE_KEY: VAPID_PRIVATE,
      }),
      store: createWebPushDeliveryStore(pool),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response(null, { status: 201 });
      }) as typeof fetch,
      now: () => new Date("2026-08-11T05:00:00.000Z"),
      nowSeconds: () => 1_775_000_000,
    });

    await expect(
      sender.send({
        taskId: value.taskId,
        event: "finished",
        transitionKey: "connected-local-sender",
        subscription,
        payload: JSON.stringify({ title: "Synthetic", body: "Local-only payload" }),
      }),
    ).resolves.toEqual({ outcome: "sent", statusCode: 201 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: subscription.endpoint,
      init: { method: "POST", redirect: "manual" },
    });
    expect(
      (
        await pool.query<{ outcome: string; status_code: number }>(
          "SELECT outcome, status_code FROM push_deliveries WHERE task_id = $1 AND transition_key = $2",
          [value.taskId, "connected-local-sender"],
        )
      ).rows,
    ).toEqual([{ outcome: "sent", status_code: 201 }]);
  });
});
