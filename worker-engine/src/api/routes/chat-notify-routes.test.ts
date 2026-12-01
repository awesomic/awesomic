import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import pg from "pg";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { getChatDetail } from "@/chat/detail.ts";
import { listChatSidebar } from "@/chat/sidebar-feed.ts";
import { createChatCoreRouteEntries } from "./chat-core-routes.ts";
import { createChatNotifyRouteEntries } from "./chat-notify-routes.ts";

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
const presence = new Set<string>();
const redis = {
  set: async (key: string) => {
    presence.add(key);
    return "OK";
  },
  del: async (key: string) => Number(presence.delete(key)),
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

test("notification preferences persist, default reset deletes override, DM rejects mentions, sidebar muted", async () => {
  const created = await request("/chats", owner, "POST", {
    kind: "group_chat",
    title: "Muted group",
    project_id: project,
    member_ids: [peer],
  });
  expect(created.status).toBe(201);
  const { chat } = (await created.json()) as { chat: { id: string } };
  let response = await request(`/chats/${chat.id}/notifications`, peer);
  expect(await response.json()).toMatchObject({ level: "all", is_default: true });
  response = await request(`/chats/${chat.id}/notifications`, peer, "PUT", { level: "off" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ level: "off", is_default: false });
  const context = { userId: peer, teamId: team, role: "member", viewerScope: "all" } as unknown as Parameters<
    typeof getChatDetail
  >[1];
  expect((await getChatDetail(pool, context, chat.id)).notify.level).toBe("off");
  expect((await listChatSidebar(pool, context)).groups.find((row) => row.id === chat.id)?.muted).toBe(true);
  expect((await listChatSidebar(pool, context)).groups.find((row) => row.id === chat.id)?.unread).toBe(true);
  response = await request("/me/settings", peer, "PATCH", { chat_push_default: "mentions" });
  expect(response.status).toBe(200);
  expect(await (await request(`/chats/${chat.id}/notifications`, peer)).json()).toMatchObject({ level: "off" });
  await request(`/chats/${chat.id}/notifications`, peer, "PUT", { level: "mentions" });
  expect(
    (await pool.query("SELECT * FROM chat_notification_prefs WHERE user_id=$1 AND chat_id=$2", [peer, chat.id])).rows,
  ).toHaveLength(0);
  const dm = (await (await request("/chats", owner, "POST", { kind: "dm", user_id: peer })).json()) as {
    chat: { id: string };
  };
  expect(await (await request(`/chats/${dm.chat.id}/notifications`, peer)).json()).toMatchObject({ level: "all" });
  expect((await request(`/chats/${dm.chat.id}/notifications`, peer, "PUT", { level: "mentions" })).status).toBe(400);
  await request(`/chats/${dm.chat.id}/notifications`, peer, "PUT", { level: "off" });
  expect((await request("/me/settings", peer)).status).toBe(200);
  expect((await request("/me/settings/chat-notifications", peer, "DELETE")).status).toBe(200);
  expect((await pool.query("SELECT * FROM chat_notification_prefs WHERE user_id=$1", [peer])).rows).toHaveLength(0);
  expect((await request("/me/presence", peer, "POST", { chat_id: chat.id })).status).toBe(200);
  expect([...presence]).toEqual([`chat:focused:${peer}:${chat.id}`]);
  expect((await request(`/me/presence/${chat.id}`, peer, "DELETE")).status).toBe(200);
  expect(presence.size).toBe(0);
  await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [team]);
  expect((await request("/me/settings", peer)).status).toBe(404);
});
