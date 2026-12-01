import { describe, expect, test } from "bun:test";
import { createNativePushTokenRoutes } from "../../api/routes/native-push-tokens.ts";
import type { PgPool } from "../../db/pool.ts";
import { OSS_EDITION_HEADER, OSS_EDITION_NOT_INSTALLED } from "../../ee/not-installed.ts";
import { createNativePushTokenStore } from "../native-push-token-store.ts";
import { createOneSignalSender, loadOneSignalConfigFromEnv } from "../onesignal-sender.ts";
import { createTaskSettlementNotifier } from "../task-settlement-notifier.ts";

// Public edition only: native (app) push is absent, web push is core. The real core notifier runs
// against the native-push stubs and must still deliver through web push.

function webPushFixture() {
  const sends: unknown[] = [];
  let fire: (() => void | Promise<void>) | null = null;
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("scheduled_run_executions")) return { rows: [{ scheduled: false }] };
      if (sql.includes("FROM tasks t"))
        return {
          rows: [{ created_by: "u1", team_id: "t1", project_id: null, title: "T", feature_flags: { web_push: true } }],
        };
      if (sql.includes("FROM task_notification_followers f"))
        return { rows: [{ user_id: "u1", user_role: "user", team_id: "t1", team_role: "member" }] };
      if (sql.includes("chat_read_receipts")) return { rows: [] };
      if (sql.includes("push_subscriptions"))
        return {
          rows: [
            {
              id: "s1",
              user_id: "u1",
              session_id: "b1",
              endpoint: "https://push.example/s1",
              p256dh: "p",
              auth: "a",
              hide_preview: false,
            },
          ],
        };
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
  const notifier = createTaskSettlementNotifier({
    pool,
    config: { enabled: true, publicKey: "public", privateKey: null, maxPerUserPerHour: 10 },
    publicAppUrl: "https://studio.example.com",
    sender: {
      async send(input) {
        sends.push(input);
        return { outcome: "sent", statusCode: 201 };
      },
    },
    deliveryStore: {
      async recordDecision() {},
      async admitSettlement() {
        return { kind: "admitted" };
      },
      async settleSettlement() {},
    },
    nativeSender: createOneSignalSender({ config: loadOneSignalConfigFromEnv({}) }),
    nativeTokenStore: createNativePushTokenStore(pool),
    logger: { warn() {} },
    now: () => new Date("2026-08-11T00:00:00.000Z"),
    schedule(fn) {
      fire = fn;
    },
  });
  notifier.notifyTaskSettled({
    taskId: "task-a",
    sessionId: "session-a",
    outcome: "finished",
    transitionKey: "k",
    settlementActivityAt: new Date("2026-08-10T23:59:00.000Z"),
  });
  return { sends, fire: async () => fire?.() };
}

describe("native push is absent, web push still delivers", () => {
  test("a settled task reaches the browser through web push", async () => {
    const f = webPushFixture();
    await f.fire();
    expect(f.sends).toHaveLength(1);
  });

  test("native push config, sender, token store and routes are the switched-off ones", async () => {
    expect(loadOneSignalConfigFromEnv({ ONESIGNAL_APP_ID: "x", ONESIGNAL_APP_API_KEY: "y" })).toEqual({
      enabled: false,
    });
    expect(await createOneSignalSender({ config: { enabled: false } }).send({})).toEqual({
      outcome: "unconfigured",
      errorCategory: null,
      invalidSubscriptionIds: [],
    });
    expect(await createNativePushTokenStore(null).listForUser("u1")).toEqual([]);
    const response = await createNativePushTokenRoutes(null).create(
      new Request("http://studio.test/native-push-tokens"),
      {},
    );
    expect(response.status).toBe(404);
    expect(response.headers.get(OSS_EDITION_HEADER)).toBe(OSS_EDITION_NOT_INSTALLED);
  });
});
