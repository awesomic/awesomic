import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import pg from "pg";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { getChatDetail } from "@/chat/detail.ts";
import type { PgPool } from "@/db/pool.ts";
import { createChatCoreRouteEntries } from "./chat-core-routes.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const team = randomUUID(),
  project = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID();
const tokens = new Map([
  [owner, randomUUID()],
  [peer, randomUUID()],
]);
const hints: { channel: string; body: string }[] = [];
let publicationGate: Promise<void> | null = null;
const redis = {
  publish: async (_channel: string, body: string) => {
    hints.push({ channel: _channel, body });
    await publicationGate;
    return 0;
  },
} as unknown as Redis;
const entries = createChatCoreRouteEntries({ pool, redis });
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
test("authenticated route journey creates, replays, lists and reads a people message", async () => {
  let response = await request("/chats", owner, "POST", {
    kind: "group_chat",
    title: "Group",
    project_id: project,
    member_ids: [peer],
  });
  expect(response.status).toBe(201);
  const { chat } = (await response.json()) as { chat: { id: string } };
  expect((await request(`/chats/${chat.id}`, peer)).status).toBe(200);
  const input = { id: randomUUID(), body: "Hello", mentioned_user_ids: [peer] };
  response = await request(`/chats/${chat.id}/messages`, owner, "POST", input);
  expect(response.status).toBe(201);
  expect(Object.keys(await response.json())).toEqual(["message"]);
  expect((await request(`/chats/${chat.id}/messages`, owner, "POST", input)).status).toBe(200);
  const sidebar = (await (await request("/sidebar/chats", peer)).json()) as {
    groups: { id: string; unread: boolean }[];
  };
  expect(sidebar.groups.find((row) => row.id === chat.id)?.unread).toBe(true);
  const messages = (await (await request(`/chats/${chat.id}/messages`, peer)).json()) as {
    messages: { body: string }[];
  };
  expect(messages.messages.some((m) => m.body === "Hello")).toBe(true);
  expect((await request(`/chats/${chat.id}/mention-candidates`, peer)).status).toBe(200);
  const renamed = await request(`/chats/${chat.id}`, owner, "PATCH", { title: "Renamed group" });
  expect(renamed.status).toBe(200);
  expect(((await renamed.json()) as { chat: { title: string } }).chat.title).toBe("Renamed group");
  const beforeEdit = hints.length;
  expect((await request(`/chats/${chat.id}/messages/${input.id}`, owner, "PATCH", { body: "Edited" })).status).toBe(
    200,
  );
  await waitForHint(beforeEdit, peer, chat.id);
  const beforePin = hints.length;
  const pin = await request(`/chats/${chat.id}/messages/${input.id}/pin`, peer, "PUT");
  expect(pin.status).toBe(200);
  expect(((await pin.json()) as { message: { pin?: { by_name: string } } }).message.pin?.by_name).toBe("Person");
  await waitForHint(beforePin, owner, chat.id);
  const pins = (await (await request(`/chats/${chat.id}/pins`, owner)).json()) as { messages: { id: string }[] };
  expect(pins.messages.map((m) => m.id)).toEqual([input.id]);
  const unpin = await request(`/chats/${chat.id}/messages/${input.id}/pin`, owner, "DELETE");
  expect(unpin.status).toBe(200);
  expect(((await unpin.json()) as { message: { pin?: unknown } }).message.pin).toBeUndefined();
  // A chat is pinned for the caller only.
  expect((await request(`/chats/${chat.id}/pin`, peer, "PUT", { pinned: true })).status).toBe(200);
  expect((await request(`/chats/${chat.id}/pin`, peer, "PUT", { pinned: "yes" })).status).toBe(400);
  const pinnedFor = async (user: typeof owner) =>
    (
      (await (await request("/sidebar/chats", user)).json()) as { groups: { id: string; pinned: boolean }[] }
    ).groups.find((row) => row.id === chat.id)?.pinned;
  expect(await pinnedFor(peer)).toBe(true);
  expect(await pinnedFor(owner)).toBe(false);
  expect((await request(`/chats/${chat.id}/pin`, peer, "PUT", { pinned: false })).status).toBe(200);
  expect(await pinnedFor(peer)).toBe(false);
  const beforeDelete = hints.length;
  expect((await request(`/chats/${chat.id}/messages/${input.id}`, owner, "DELETE")).status).toBe(204);
  await waitForHint(beforeDelete, peer, chat.id);
  expect((await request("/chats", owner, "POST", { kind: "unknown" })).status).toBe(400);
});
test("pin routes: a member pins with PUT, the list shows it, DELETE unpins; an outsider is refused", async () => {
  let response = await request("/chats", owner, "POST", {
    kind: "group_chat",
    title: "Pins",
    project_id: project,
    member_ids: [peer],
  });
  const { chat } = (await response.json()) as { chat: { id: string } };
  const id = randomUUID();
  expect((await request(`/chats/${chat.id}/messages`, owner, "POST", { id, body: "Pin me" })).status).toBe(201);
  const beforePin = hints.length;
  response = await request(`/chats/${chat.id}/messages/${id}/pin`, peer, "PUT");
  expect(response.status).toBe(200);
  expect(((await response.json()) as { message: { pin?: { by_user_id: string } } }).message.pin?.by_user_id).toBe(peer);
  await waitForHint(beforePin, owner, chat.id);
  const list = (await (await request(`/chats/${chat.id}/pins`, owner)).json()) as {
    messages: { id: string; pin: { by_user_id: string } }[];
    complete: boolean;
  };
  expect(list).toMatchObject({ complete: true, messages: [{ id, pin: { by_user_id: peer } }] });
  response = await request(`/chats/${chat.id}/messages/${id}/pin`, owner, "DELETE");
  expect(response.status).toBe(200);
  expect(((await response.json()) as { message: { pin?: unknown } }).message.pin).toBeUndefined();
  expect(((await (await request(`/chats/${chat.id}/pins`, owner)).json()) as { messages: unknown[] }).messages).toEqual(
    [],
  );
  const outsider = randomUUID();
  tokens.set(outsider, randomUUID());
  await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Outsider',$3)", [
    outsider,
    `${outsider}@test.local`,
    team,
  ]);
  // A teammate who is not in the group: past the feature flag, refused by chat membership.
  await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, outsider]);
  await pool.query("INSERT INTO sessions(user_id,token) VALUES($1,$2)", [outsider, tokens.get(outsider)]);
  try {
    expect((await request(`/chats/${chat.id}/messages/${id}/pin`, outsider, "PUT")).status).toBe(403);
    expect((await request(`/chats/${chat.id}/pins`, outsider)).status).toBe(403);
  } finally {
    await pool.query("DELETE FROM users WHERE id=$1", [outsider]);
  }
});
// The chat authorization seed read that every loadChatForPerson call starts with.
const CHAT_SEED_READ = /parent_task_id AS "parentTaskId" FROM tasks WHERE id=\$1 AND archived_at IS NULL/;
test("GET /chats/:id loads the chat once and answers exactly what the standalone reader does", async () => {
  const created = await request("/chats", owner, "POST", { kind: "group_chat", title: "Once", member_ids: [peer] });
  const { chat } = (await created.json()) as { chat: { id: string } };
  expect((await request(`/chats/${chat.id}/messages`, owner, "POST", { id: randomUUID(), body: "Seen?" })).status).toBe(
    201,
  );
  await pool.query(
    "INSERT INTO chat_read_receipts(task_id,user_id,last_read_activity_at,viewed_at) VALUES($1,$2,now(),now())",
    [chat.id, peer],
  );
  let seedReads = 0;
  const counting = new Proxy(pool, {
    get: (target, key) =>
      key === "query"
        ? (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string" && CHAT_SEED_READ.test(sql)) seedReads++;
            return (target.query as (...args: unknown[]) => unknown)(sql, ...rest);
          }
        : Reflect.get(target, key),
  }) as unknown as PgPool;
  const countingDispatcher = createRouteDispatcher({
    entries: createChatCoreRouteEntries({ pool: counting, redis }),
    requireAuth: true,
    hasAuthCredential: (r) => r.headers.has("Authorization"),
    unauthorizedResponse: () => new Response(null, { status: 401 }),
  });
  const response = await countingDispatcher.handle(
    new Request(`http://test/chats/${chat.id}`, { headers: { Authorization: `Bearer ${tokens.get(owner)}` } }),
  );
  expect(response?.status).toBe(200);
  expect(seedReads).toBe(1);
  // The route accepts any-case UUIDs; the preloaded chat must still match.
  expect((await request(`/chats/${chat.id.toUpperCase()}`, owner)).status).toBe(200);
  const standalone = await getChatDetail(pool, { userId: owner, teamId: team } as never, chat.id);
  expect(standalone.seen?.user_ids).toEqual([peer]);
  expect(await response?.text()).toBe(JSON.stringify({ chat: standalone }));
});
test("flag-off all registered core endpoints reject before writes", async () => {
  await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [team]);
  try {
    for (const entry of entries) {
      if (!entry.path) throw new Error("Missing route template");
      const path = entry.path
        .replace(/:chatId\(uuid\)/g, randomUUID())
        .replace(/:userId\(uuid\)/g, peer)
        .replace(/:messageId\(uuid\)/g, randomUUID())
        .replace(/:projectId\(uuid\)/g, project);
      const method = entry.method as string;
      expect(
        (await request(path, owner, method, method === "GET" || method === "DELETE" ? undefined : {})).status,
      ).toBe(404);
    }
  } finally {
    await pool.query("UPDATE teams SET feature_flags='{\"chat_v1\":true}' WHERE id=$1", [team]);
  }
});

test("unauthorized chat access is rejected identically before both flag states", async () => {
  const chat = randomUUID(),
    outsider = randomUUID();
  tokens.set(outsider, randomUUID());
  await pool.query("INSERT INTO users(id,email,name,team_id)VALUES($1,$2,'Outsider',$3)", [
    outsider,
    `${outsider}@test.local`,
    team,
  ]);
  await pool.query("INSERT INTO memberships(team_id,user_id,role)VALUES($1,$2,'member')", [team, outsider]);
  await pool.query("INSERT INTO sessions(user_id,token)VALUES($1,$2)", [outsider, tokens.get(outsider)]);
  await pool.query(
    "INSERT INTO tasks(id,team_id,project_id,created_by,title,kind)VALUES($1,$2,$3,$4,'Private members','group_chat')",
    [chat, team, project, owner],
  );
  await pool.query("INSERT INTO task_members(task_id,user_id,role)VALUES($1,$2,'owner')", [chat, owner]);
  try {
    for (const enabled of [true, false]) {
      await pool.query("UPDATE teams SET feature_flags=$2 WHERE id=$1", [team, JSON.stringify({ chat_v1: enabled })]);
      const result = await request(`/chats/${chat}`, outsider);
      expect(result.status).toBe(403);
      expect(await result.json()).toMatchObject({ code: "NOT_A_MEMBER" });
    }
  } finally {
    await pool.query("UPDATE teams SET feature_flags='{\"chat_v1\":true}' WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=$1", [outsider]);
  }
});

async function waitForHint(after: number, userId: string, chatId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const match = hints
      .slice(after)
      .find(
        (h) =>
          h.channel === `user:${userId}:events` &&
          JSON.parse(h.body).type === "chat_activity" &&
          JSON.parse(h.body).payload.chat_id === chatId,
      );
    if (match) return JSON.parse(match.body) as { payload: { last_activity_at: string } };
    await Bun.sleep(5);
  }
  throw new Error("Peer did not receive chat activity invalidation");
}

test("edit/delete return after commit while peer invalidation delivery is blocked, including unchanged timestamps", async () => {
  const created = await request("/chats", owner, "POST", {
    kind: "group_chat",
    title: "Async hints",
    project_id: project,
    member_ids: [peer],
  });
  const { chat } = (await created.json()) as { chat: { id: string } };
  const message = randomUUID();
  const beforeSend = hints.length;
  expect((await request(`/chats/${chat.id}/messages`, owner, "POST", { id: message, body: "Original" })).status).toBe(
    201,
  );
  const sentHint = await waitForHint(beforeSend, peer, chat.id);
  for (const method of ["PATCH", "DELETE"]) {
    let release = () => {};
    publicationGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = hints.length;
    try {
      const result = await Promise.race([
        request(
          `/chats/${chat.id}/messages/${message}`,
          owner,
          method,
          method === "PATCH" ? { body: "Changed" } : undefined,
        ),
        Bun.sleep(1000).then(() => {
          throw new Error("Response waited for notification delivery");
        }),
      ]);
      expect(result.status).toBe(method === "PATCH" ? 200 : 204);
      const row = (await pool.query("SELECT body,deleted_at FROM chat_messages WHERE id=$1", [message])).rows[0];
      expect(row.body).toBe(method === "PATCH" ? "Changed" : "");
      expect(row.deleted_at !== null).toBe(method === "DELETE");
      const peerHint = await waitForHint(before, peer, chat.id);
      expect(peerHint.payload.last_activity_at).toBe(sentHint.payload.last_activity_at);
    } finally {
      release();
      publicationGate = null;
    }
  }
});

test("full member roster enforces active chat membership", async () => {
  const created = await request("/chats", owner, "POST", {
    kind: "group_chat",
    title: "Roster",
    project_id: project,
    member_ids: [peer],
  });
  const { chat } = (await created.json()) as { chat: { id: string } };
  const response = await request(`/chats/${chat.id}/members`, peer);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { members: { id: string }[] };
  expect(body.members.map((m) => m.id).sort()).toEqual([owner, peer].sort());
  expect((await request(`/chats/${chat.id}/members/${peer}`, owner, "DELETE")).status).toBe(204);
  expect((await request(`/chats/${chat.id}/members`, peer)).status).toBe(403);
  expect((await request(`/chats/${chat.id}/members`, owner)).status).toBe(200);
  const page = (await (await request(`/chats/${chat.id}/messages`, owner)).json()) as {
    messages: { source: string; body: string; system?: { event: string } }[];
  };
  expect(page.messages.some((m) => m.system?.event === "created" && m.body.includes("created this group"))).toBe(true);
  expect(page.messages.some((m) => m.system?.event === "left" && m.body.includes("left"))).toBe(true);
  await request(`/chats/${chat.id}/members`, owner, "POST", { user_ids: [peer] });
  const after = (await (await request(`/chats/${chat.id}/messages`, owner)).json()) as typeof page;
  expect(after.messages.some((m) => m.system?.event === "joined" && m.body.includes("invited by"))).toBe(true);
});
