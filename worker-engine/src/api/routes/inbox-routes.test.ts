import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { createInboxRouteEntries } from "./inbox-routes.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }),
  team = randomUUID(),
  user = randomUUID(),
  token = randomUUID();
const dispatcher = createRouteDispatcher({
  entries: createInboxRouteEntries(pool),
  requireAuth: true,
  hasAuthCredential: (r) => r.headers.has("Authorization"),
  unauthorizedResponse: () => new Response(null, { status: 401 }),
});
const request = (path: string, auth = true) =>
  dispatcher.handle(new Request(`http://test${path}`, { headers: auth ? { Authorization: `Bearer ${token}` } : {} }));
beforeAll(async () => {
  await pool.query(
    "INSERT INTO teams(id,name,slug,feature_flags) VALUES($1::uuid,'Inbox routes',$1::text,'{\"chat_v1\":true}')",
    [team],
  );
  await pool.query("INSERT INTO users(id,email,team_id) VALUES($1,$2,$3)", [user, `${user}@test.local`, team]);
  await pool.query("INSERT INTO memberships(user_id,team_id,role) VALUES($1,$2,'owner')", [user, team]);
  await pool.query("INSERT INTO sessions(user_id,token) VALUES($1,$2)", [user, token]);
});
afterAll(async () => {
  await pool.query("DELETE FROM users WHERE id=$1", [user]);
  await pool.query("DELETE FROM teams WHERE id=$1", [team]);
  await pool.end();
});
test("authenticated derived routes return same count, validate cursor and fail closed with flag off", async () => {
  expect((await request("/inbox", false))?.status).toBe(401);
  const inbox = await request("/inbox");
  expect(inbox?.status).toBe(200);
  expect(await inbox?.json()).toEqual({
    needs_you: 0,
    by_zone: { tasks: 0, messages: 0, messages_dot: 0 },
    rows: [],
    next_cursor: null,
  });
  expect(await (await request("/me/badges"))?.json()).toEqual({
    needs_you: 0,
    by_zone: { tasks: 0, messages: 0, messages_dot: 0 },
  });
  expect((await request("/inbox?cursor=invalid"))?.status).toBe(400);
  await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [team]);
  expect((await request("/inbox"))?.status).toBe(404);
  expect((await request("/me/badges"))?.status).toBe(404);
});
