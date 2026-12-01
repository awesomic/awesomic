import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import pg from "pg";
import { isDbReachable, isRedisReachable } from "@/__tests__/setup.ts";
import { createUserEventBus, publishChatUserEvent } from "./user-event-bus.ts";

// Real rows and a real Redis pub/sub; skips without them (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();
const REDIS_AVAILABLE = await isRedisReachable();

describe.skipIf(!DB_AVAILABLE || !REDIS_AVAILABLE)("user-event-bus (real PostgreSQL and Redis)", () => {
  test("Redis activity reaches a visible member within one second and never a non-viewer", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) throw new Error("Test Redis URL required");
    const pub = new Redis(redisUrl),
      sub = new Redis(redisUrl);
    const bus = createUserEventBus(pub, sub);
    const team = randomUUID(),
      project = randomUUID(),
      chat = randomUUID(),
      owner = randomUUID(),
      peer = randomUUID(),
      hidden = randomUUID(),
      outside = randomUUID();
    try {
      for (const user of [owner, peer, hidden, outside])
        await pool.query("INSERT INTO users(id,email,team_id) VALUES($1,$2,NULL)", [user, `${user}@test.local`]);
      await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Events',$1::text)", [team]);
      // A group belongs to its team: `hidden` is still on the group's roster but has left the team.
      for (const user of [owner, peer])
        await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, user]);
      await pool.query("UPDATE users SET team_id=$1 WHERE id=ANY($2::uuid[])", [team, [owner, peer]]);
      await pool.query(
        "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Events',$1::text,$3,'private')",
        [project, team, owner],
      );
      await pool.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer')", [
        project,
        peer,
      ]);
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,created_by,title,kind) VALUES($1,$2,$3,$4,'Events','group_chat')",
        [chat, team, project, owner],
      );
      for (const user of [owner, peer, hidden])
        await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [chat, user]);
      // Candidate membership/following alone must never authorize an identifier hint.
      await pool.query(
        "INSERT INTO task_notification_followers(task_id,user_id,following,source)VALUES($1,$2,true,'explicit')",
        [chat, outside],
      );
      const received: string[] = [];
      await Promise.all(
        [peer, hidden, outside].map((user) =>
          bus.subscribe(user, (event) => {
            if (event.type === "chat_activity") received.push(user);
          }),
        ),
      );
      const start = Date.now();
      const queries = spyOn(pool, "query");
      await publishChatUserEvent(pool, pub, chat, {
        type: "chat_activity",
        payload: { chat_id: chat, kind: "group_chat", last_activity_at: new Date().toISOString() },
      });
      expect(queries).toHaveBeenCalledTimes(1);
      queries.mockRestore();
      while (!received.length && Date.now() - start < 1000) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(received).toEqual([peer]);
      expect(Date.now() - start).toBeLessThan(1000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(received).toEqual([peer]);
    } finally {
      await bus.shutdown();
      await Promise.all([pub.quit(), sub.quit()]);
      await pool.query("DELETE FROM tasks WHERE id=$1", [chat]);
      await pool.query("DELETE FROM teams WHERE id=$1", [team]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, peer, hidden, outside]]);
      await pool.end();
    }
  });
});
