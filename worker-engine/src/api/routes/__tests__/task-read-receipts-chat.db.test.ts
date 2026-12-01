import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { guardLegacyTaskRoute } from "@/api/middleware/legacy-task-route-guard.ts";
import { createTaskReadReceiptRoutes } from "../task-read-receipts.ts";

const available = await isDbReachable();
describe.skipIf(!available)("chat receipts use membership, not legacy administrator/project shortcuts", () => {
  let pool: PgPool;
  const cleanup: { team: string; project: string; users: string[]; chats: string[] }[] = [];
  beforeAll(async () => {
    pool = await getTestPool();
  });
  afterEach(async () => {
    for (const f of cleanup.splice(0)) {
      await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [f.chats]);
      await pool.query("DELETE FROM projects WHERE id=$1", [f.project]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [f.users]);
      await pool.query("DELETE FROM teams WHERE id=$1", [f.team]);
    }
  });
  async function fixture() {
    const f = {
      team: randomUUID(),
      project: randomUUID(),
      users: [randomUUID(), randomUUID(), randomUUID()] as [string, string, string],
      chats: [randomUUID(), randomUUID(), randomUUID()] as [string, string, string],
    };
    cleanup.push(f);
    await pool.query(
      "INSERT INTO teams(id,name,slug,feature_flags) VALUES($1::uuid,'Receipt',$1::text,'{\"chat_v1\":true}')",
      [f.team],
    );
    for (const [i, id] of f.users.entries()) {
      await pool.query("INSERT INTO users(id,email,name,team_id,role) VALUES($1,$2,'Receipt',$3,$4)", [
        id,
        `${id}@test.local`,
        f.team,
        i === 2 ? "admin" : "user",
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        f.team,
        id,
        i === 0 ? "owner" : "member",
      ]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Receipt',$1::text,$3)",
      [f.project, f.team, f.users[0]],
    );
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer')", [
      f.project,
      f.users[1],
    ]);
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title) VALUES($1,'group_chat',$2,$3,$4,'Receipt')",
      [f.chats[0], f.team, f.project, f.users[0]],
    );
    await pool.query("INSERT INTO tasks(id,kind,team_id,created_by,dm_key) VALUES($1,'dm',$2,$3,$4)", [
      f.chats[1],
      f.team,
      f.users[0],
      f.users.slice(0, 2).sort().join(":"),
    ]);
    for (const chat of f.chats.slice(0, 2))
      for (const uid of f.users.slice(0, 2))
        await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [chat, uid]);
    const root = (
      await pool.query("INSERT INTO chat_messages(task_id,author_user_id,body) VALUES($1,$2,'Root') RETURNING id", [
        f.chats[0],
        f.users[0],
      ])
    ).rows[0].id;
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title,parent_task_id,root_message_id) VALUES($1,'thread',$2,$3,$4,'Thread',$5,$6)",
      [f.chats[2], f.team, f.project, f.users[0], f.chats[0], root],
    );
    const ctx = (i: number) =>
      ({
        userId: f.users[i],
        userRole: i === 2 ? "admin" : "user",
        teamId: f.team,
        teamRole: i === 0 ? "owner" : "member",
        name: "Receipt",
        email: "fixture@test.local",
        sessionToken: "fixture",
        teamName: "Receipt",
      }) as AuthContext;
    const latest = async (id: string) =>
      (
        await pool.query("SELECT last_activity_at FROM tasks WHERE id=$1", [id])
      ).rows[0].last_activity_at.toISOString() as string;
    const request = (id: string, time: string) =>
      new Request(`https://app.test/tasks/${id}/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ activity_at: time }),
      });
    return { ...f, ctx, latest, request, group: f.chats[0], dm: f.chats[1], thread: f.chats[2] };
  }
  test("group viewer and thread viewer can acknowledge and clear receipts", async () => {
    const f = await fixture();
    const routes = createTaskReadReceiptRoutes(pool);
    for (const id of [f.group, f.thread]) {
      const req = f.request(id, await f.latest(id));
      await guardLegacyTaskRoute(pool, req, f.ctx(1));
      expect((await routes.markRead(req, id, f.ctx(1))).status).toBe(204);
      expect(
        (await pool.query("SELECT user_id FROM chat_read_receipts WHERE task_id=$1 AND user_id=$2", [id, f.users[1]]))
          .rowCount,
      ).toBe(1);
      expect(
        (await routes.markUnread(new Request(`https://app.test/tasks/${id}/read`, { method: "DELETE" }), id, f.ctx(1)))
          .status,
      ).toBe(204);
    }
  });
  test("a receipt on a people chat announces it so open copies refresh their Seen line", async () => {
    const f = await fixture();
    const seen: string[][] = [];
    const routes = createTaskReadReceiptRoutes(pool, undefined, undefined, async (ids) => {
      seen.push(ids);
    });
    expect((await routes.markRead(f.request(f.group, await f.latest(f.group)), f.group, f.ctx(1))).status).toBe(204);
    expect(seen).toEqual([[f.group]]);
  });
  test("administrator without a chat membership has no receipt bypass", async () => {
    const f = await fixture();
    const routes = createTaskReadReceiptRoutes(pool);
    for (const id of f.chats) {
      await expect(guardLegacyTaskRoute(pool, f.request(id, await f.latest(id)), f.ctx(2))).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(routes.markRead(f.request(id, await f.latest(id)), id, f.ctx(2))).rejects.toMatchObject({
        statusCode: 403,
      });
    }
  });
  test("retained DM membership permits read/clear after team removal", async () => {
    const f = await fixture();
    await pool.query("DELETE FROM memberships WHERE user_id=$1", [f.users[1]]);
    const req = f.request(f.dm, await f.latest(f.dm));
    await guardLegacyTaskRoute(pool, req, f.ctx(1));
    expect((await createTaskReadReceiptRoutes(pool).markRead(req, f.dm, f.ctx(1))).status).toBe(204);
  });
  test("batch never shares one group's membership verdict with another and clamps newest people activity", async () => {
    const f = await fixture();
    const hidden = randomUUID();
    f.chats.push(hidden);
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,title) VALUES($1,'group_chat',$2,$3,$4,'Hidden')",
      [hidden, f.team, f.project, f.users[0]],
    );
    const body = {
      receipts: [
        { task_id: f.group, activity_at: "2099-01-01T00:00:00.000Z" },
        { task_id: hidden, activity_at: "2099-01-01T00:00:00.000Z" },
      ],
    };
    const response = await createTaskReadReceiptRoutes(pool).markManyRead(
      new Request("https://app.test/tasks/read-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      f.ctx(1),
    );
    expect(await response.json()).toEqual({ accepted: 1, skipped: 1 });
    const receipt = (
      await pool.query(
        "SELECT last_read_activity_at,viewed_at FROM chat_read_receipts WHERE task_id=$1 AND user_id=$2",
        [f.group, f.users[1]],
      )
    ).rows[0];
    expect(receipt.last_read_activity_at.toISOString()).toBe(await f.latest(f.group));
    expect(receipt.viewed_at >= receipt.last_read_activity_at).toBe(true);
  });
  test("clock-stamped people messages are accepted even when newer than transaction-start now", async () => {
    const f = await fixture();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO chat_messages(task_id,author_user_id,body) SELECT $1,$2,'Clock' FROM generate_series(1,30)",
        [f.group, f.users[0]],
      );
      const latest = (
        await client.query("SELECT last_activity_at FROM tasks WHERE id=$1", [f.group])
      ).rows[0].last_activity_at.toISOString();
      expect(
        (
          await createTaskReadReceiptRoutes(client as unknown as PgPool).markRead(
            f.request(f.group, latest),
            f.group,
            f.ctx(1),
          )
        ).status,
      ).toBe(204);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });
  test("flag off preserves legacy receipts but hides chat-only receipt writes", async () => {
    const f = await fixture();
    await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [f.team]);
    await expect(
      createTaskReadReceiptRoutes(pool).markRead(f.request(f.group, await f.latest(f.group)), f.group, f.ctx(1)),
    ).rejects.toMatchObject({ statusCode: 403 });
    const legacy = randomUUID();
    f.chats.push(legacy);
    await pool.query("INSERT INTO tasks(id,team_id,created_by,title) VALUES($1,$2,$3,'Legacy')", [
      legacy,
      f.team,
      f.users[0],
    ]);
    expect(
      (await createTaskReadReceiptRoutes(pool).markRead(f.request(legacy, await f.latest(legacy)), legacy, f.ctx(0)))
        .status,
    ).toBe(204);
  });
  test("flag-off legacy activity ceiling and transaction-start viewed_at remain unchanged", async () => {
    const f = await fixture(),
      legacy = randomUUID();
    f.chats.push(legacy);
    await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [f.team]);
    await pool.query(
      "INSERT INTO tasks(id,team_id,created_by,title,last_activity_at)VALUES($1,$2,$3,'Legacy clock',clock_timestamp()+interval '1 hour')",
      [legacy, f.team, f.users[0]],
    );
    await expect(
      createTaskReadReceiptRoutes(pool).markRead(
        f.request(legacy, new Date(Date.now() + 60000).toISOString()),
        legacy,
        f.ctx(0),
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const started = (await client.query("SELECT now() AS started")).rows[0].started;
      await client.query("SELECT pg_sleep(0.02)");
      const activity = (await client.query("SELECT updated_at FROM tasks WHERE id=$1", [legacy])).rows[0].updated_at;
      const result = await createTaskReadReceiptRoutes(client as unknown as PgPool).markRead(
        f.request(legacy, activity.toISOString()),
        legacy,
        f.ctx(0),
      );
      expect(result.status).toBe(204);
      expect(
        (
          await client.query("SELECT viewed_at FROM chat_read_receipts WHERE user_id=$1 AND task_id=$2", [
            f.users[0],
            legacy,
          ])
        ).rows[0].viewed_at,
      ).toEqual(started);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });
});
