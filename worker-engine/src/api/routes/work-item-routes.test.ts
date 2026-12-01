import { describe, expect, test } from "bun:test";
import { createWorkItemRouteEntries } from "./work-item-routes.ts";

describe("work item route contract", () => {
  test("registers all guarded endpoints", () => {
    const entries = createWorkItemRouteEntries({ pool: {} as never } as never);
    expect(entries.map((x) => x.id)).toEqual([
      "work-items.create",
      "work-items.get",
      "work-items.patch",
      "work-items.start",
      "work-items.link",
      "work-items.unlink",
      "work-items.chat",
    ]);
    expect(entries.every((x) => x.access === "auth")).toBe(true);
  });
});

import { afterAll, beforeAll } from "bun:test";
import pg from "pg";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import type { WorkItemRouteDeps } from "./work-item-routes.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const team = crypto.randomUUID(),
  project = crypto.randomUUID(),
  user = crypto.randomUUID(),
  outsider = crypto.randomUUID();
const token = crypto.randomUUID(),
  foreignToken = crypto.randomUUID();
const dispatcher = createRouteDispatcher({
  entries: createWorkItemRouteEntries({
    pool,
    agentSessionStore: {},
    agentMessageQueue: {},
    chatEventBus: {},
  } as unknown as WorkItemRouteDeps),
  requireAuth: true,
  hasAuthCredential: (r) => r.headers.has("Authorization"),
  unauthorizedResponse: () => new Response(null, { status: 401 }),
});
async function request(path: string, method = "GET", body?: unknown, auth = token) {
  const result = await dispatcher.handle(
    new Request(`http://test${path}`, {
      method,
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  if (!result) throw new Error("Missing route");
  return result;
}
beforeAll(async () => {
  await pool.query(
    "INSERT INTO teams(id,name,slug,feature_flags)VALUES($1::uuid,'Routes',$1::text,'{\"chat_v1\":true}')",
    [team],
  );
  for (const [id, t] of [
    [user, token],
    [outsider, foreignToken],
  ]) {
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [
      id,
      `${id}@test.local`,
      id === user ? team : null,
    ]);
    await pool.query("INSERT INTO sessions(user_id,token)VALUES($1,$2)", [id, t]);
  }
  await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'owner')", [user, team]);
  await pool.query(
    "INSERT INTO projects(id,team_id,created_by,name,slug,visibility)VALUES($1::uuid,$2,$3,'Routes',$1::text,'private')",
    [project, team, user],
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM work_items WHERE team_id=$1", [team]);
  await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
  await pool.query("DELETE FROM teams WHERE id=$1", [team]);
  await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[user, outsider]]);
  await pool.end();
});
test("authenticated create/read/patch/link/unlink journey and foreign denial", async () => {
  const response = await request("/work-items", "POST", {
    project_id: project,
    title: "Task",
    description: "Details",
    start: false,
  });
  expect(response.status).toBe(201);
  const created = await response.json();
  const id = created.work_item.id;
  expect((await request(`/work-items/${id}`)).status).toBe(200);
  expect((await request(`/work-items/${id}`, "GET", undefined, foreignToken)).status).toBe(404);
  const changed = await request(`/work-items/${id}`, "PATCH", { version: 1, stage: "done" });
  expect(changed.status).toBe(200);
  const stale = await request(`/work-items/${id}`, "PATCH", { version: 1, title: "Old" });
  expect(stale.status).toBe(409);
  expect((await stale.json()).current_version).toBe(2);
  expect((await (await request(`/chats/${id}/task`)).json()).id).toBe(id);
  const second = await (await request("/work-items", "POST", { project_id: project, title: "Other" })).json();
  const linked = await request(`/work-items/${id}/chats`, "POST", { chat_id: second.primary_chat_id, role: "related" });
  expect(linked.status).toBe(201);
  const link = (await linked.json()).link;
  expect((await request(`/work-items/${id}/chats/${link.id}`, "DELETE")).status).toBe(204);
});
test("flag off returns404 on every registered work-item route", async () => {
  const result = await (await request("/work-items", "POST", { project_id: project, title: "Flagged" })).json();
  const id = result.work_item.id;
  await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [team]);
  try {
    for (const [path, method, body] of [
      [`/work-items`, "POST", { project_id: project, title: "No" }],
      [`/work-items/${id}`, "GET", undefined],
      [`/work-items/${id}`, "PATCH", { version: 1, title: "No" }],
      [`/work-items/${id}/start`, "POST", {}],
      [`/work-items/${id}/chats`, "POST", { chat_id: id, role: "related" }],
      [`/work-items/${id}/chats/${crypto.randomUUID()}`, "DELETE", undefined],
      [`/chats/${id}/task`, "GET", undefined],
    ] as const)
      expect((await request(path, method, body)).status).toBe(404);
  } finally {
    await pool.query("UPDATE teams SET feature_flags='{\"chat_v1\":true}' WHERE id=$1", [team]);
  }
});
test("server dependency adapter starts a saved teammate task using shared admission", async () => {
  const result = await (
    await request("/work-items", "POST", { project_id: project, title: "Saved", description: "Do this", start: false })
  ).json();
  const response = await request(`/work-items/${result.work_item.id}/start`, "POST", {
    assignee: { kind: "person", user_id: user },
  });
  expect(response.status).toBe(200);
  const started = await response.json();
  expect(started.session_id).toBeString();
  expect(
    (
      await pool.query("SELECT count(*)::int AS n FROM agent_messages WHERE session_id=$1 AND role='user'", [
        started.session_id,
      ])
    ).rows[0].n,
  ).toBe(1);
});
