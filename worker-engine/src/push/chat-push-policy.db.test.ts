import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { createChatCoreRouteEntries } from "@/api/routes/chat-core-routes.ts";
import { createChatNotifyRouteEntries } from "@/api/routes/chat-notify-routes.ts";
import { getChatPushLevel } from "@/push/chat-push-level.ts";
import { deliverTaskPushToRecipient, type TaskPushRecipientDependencies } from "@/push/task-push-recipient.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const team = randomUUID(),
  project = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID();
const tokens = new Map([
  [owner, randomUUID()],
  [peer, randomUUID()],
]);
const hints: string[] = [];
const redis = {
  set: async () => "OK",
  publish: async (_channel: string, body: string) => {
    hints.push(body);
    return 0;
  },
} as unknown as Redis;
const entries = [...createChatCoreRouteEntries({ pool, redis }), ...createChatNotifyRouteEntries({ pool, redis })];
const dispatcher = createRouteDispatcher({
  entries,
  requireAuth: true,
  hasAuthCredential: (r) => r.headers.has("Authorization"),
  unauthorizedResponse: () => new Response(null, { status: 401 }),
});
async function request(path: string, user = owner, method = "GET", body?: unknown) {
  const response = await dispatcher.handle(
    new Request(`http://test${path}`, {
      method,
      headers: { Authorization: `Bearer ${tokens.get(user)}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  if (!response) throw new Error(`Route missing: ${method} ${path}`);
  return response;
}

describe.skipIf(!DB_AVAILABLE)("chat-push-policy (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query(
      "INSERT INTO teams(id,name,slug,feature_flags) VALUES($1::uuid,'Route tests',$1::text,'{\"chat_v1\":true}')",
      [team],
    );
    for (const id of [owner, peer]) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Person',$3)", [
        id,
        `${id}@test.local`,
        team,
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        team,
        id,
        id === owner ? "owner" : "member",
      ]);
      await pool.query("INSERT INTO sessions(user_id,token) VALUES($1,$2)", [id, tokens.get(id)]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Project',$1::text,$3,'team')",
      [project, team, owner],
    );
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM projects WHERE id=$1", [project]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, peer]]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.end();
  });

  test("real delivery gate blocks Off mentions, inherits thread parent, permits sole needs-input author exception", async () => {
    const created = await request("/chats", owner, "POST", {
      kind: "group_chat",
      title: "Push policy",
      project_id: project,
      member_ids: [peer],
    });
    const { chat } = (await created.json()) as { chat: { id: string } };
    const root = randomUUID();
    await pool.query(
      "INSERT INTO chat_messages(id,task_id,kind,author_user_id,body) VALUES($1,$2,'message',$3,'Root')",
      [root, chat.id, owner],
    );
    const thread = randomUUID();
    await pool.query(
      "INSERT INTO tasks(id,title,kind,parent_task_id,team_id,project_id,created_by,root_message_id) VALUES($1,'Thread','thread',$2,$3,$4,$5,$6)",
      [thread, chat.id, team, project, owner, root],
    );
    await pool.query(
      "INSERT INTO chat_run_summaries(task_id,agent_provider,status,turn_author_id) VALUES($1,'codex','working',$2)",
      [thread, peer],
    );
    await request(`/chats/${chat.id}/notifications`, peer, "PUT", { level: "off" });
    expect((await getChatPushLevel(pool, peer, thread))?.level).toBe("off");
    let sends = 0;
    const decisions: string[] = [];
    const deps = {
      pool,
      config: { enabled: false, maxPerUserPerHour: 100 },
      publicAppUrl: "https://test",
      now: () => new Date(),
      logger: { warn: () => {} },
      nativeTokenStore: {
        listForUser: async () => [{ id: randomUUID(), userId: peer, token: "token", hidePreview: true }],
        removeExact: async () => {},
      },
      nativeSender: {
        send: async () => {
          sends++;
          return { outcome: "sent", invalidSubscriptionIds: [], errorCategory: null };
        },
      },
      deliveryStore: {
        recordDecision: async (input: { outcome: string }) => {
          decisions.push(input.outcome);
        },
        admitSettlement: async () => ({ kind: "admitted" }),
        settleSettlement: async () => {},
      },
    } as unknown as TaskPushRecipientDependencies;
    const push = async (
      taskId: string,
      event: "mention" | "message" | "needs_input" | "failed" | "finished",
      userId = peer,
    ) =>
      deliverTaskPushToRecipient(deps, {
        taskId,
        userId,
        event,
        transitionKey: randomUUID(),
        teamId: team,
        featureFlags: { chat_v1: true },
        content: () => ({ title: "Awesomic", body: "Private", route: "https://test" }),
      });
    await push(chat.id, "mention");
    await push(chat.id, "message");
    await push(thread, "failed");
    await push(thread, "finished");
    expect(sends).toBe(0);
    await push(thread, "needs_input");
    expect(sends).toBe(1);
    await pool.query("UPDATE chat_run_summaries SET turn_author_id=$2 WHERE task_id=$1", [thread, owner]);
    await push(thread, "needs_input");
    expect(sends).toBe(1);
    await request(`/chats/${chat.id}/notifications`, peer, "PUT", { level: "mentions" });
    await push(chat.id, "message");
    expect(sends).toBe(1);
    await push(chat.id, "mention");
    expect(sends).toBe(2);
    await pool.query("UPDATE task_members SET left_at=NOW() WHERE task_id=$1 AND user_id=$2", [chat.id, peer]);
    await push(chat.id, "mention");
    expect(sends).toBe(2);
    // The group default must not silence legacy task notes delivered to an already authorized assignee.
    const agent = randomUUID();
    await pool.query(
      "INSERT INTO tasks(id,title,kind,team_id,project_id,created_by) VALUES($1,'Legacy assigned task','agent',$2,$3,$4)",
      [agent, team, project, owner],
    );
    await pool.query("UPDATE users SET chat_push_default='off' WHERE id=$1", [peer]);
    expect((await getChatPushLevel(pool, peer, agent))?.level).toBe("all");
    await pool.query("INSERT INTO chat_notification_prefs(chat_id,user_id,level) VALUES($1,$2,'off')", [agent, peer]);
    const beforeLegacy = sends;
    await push(agent, "message");
    expect(sends).toBe(beforeLegacy + 1);
    await push(agent, "mention");
    expect(sends).toBe(beforeLegacy + 1);
    expect(decisions.length).toBeGreaterThan(5);
  });
});
