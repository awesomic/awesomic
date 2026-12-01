import { afterAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { sanitizeUserEvent } from "@/events/user-event-bus.ts";
import { createWorkItemChangedPublisher } from "./work-item-changed-publisher.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });

describe.skipIf(!DB_AVAILABLE)("work-item-changed-publisher (real PostgreSQL)", () => {
  afterAll(() => pool.end());
  test("shared work-item hints include only canonically visible people, using one set query", async () => {
    const [team, owner, viewer, hidden, project, item] = Array.from({ length: 6 }, () => crypto.randomUUID()) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    await pool.query("INSERT INTO teams(id,name,slug)VALUES($1::uuid,'Hints',$1::text)", [team]);
    try {
      for (const id of [owner, viewer, hidden]) {
        await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [id, `${id}@test.local`, team]);
        await pool.query("INSERT INTO memberships(team_id,user_id,role)VALUES($1,$2,$3)", [
          team,
          id,
          id === owner ? "owner" : "member",
        ]);
      }
      await pool.query(
        "INSERT INTO projects(id,team_id,created_by,name,slug,visibility)VALUES($1::uuid,$2,$3,'Secret title',$1::text,'private')",
        [project, team, owner],
      );
      await pool.query("INSERT INTO project_collaborators(project_id,user_id,role)VALUES($1,$2,'viewer')", [
        project,
        viewer,
      ]);
      await pool.query(
        "INSERT INTO work_items(id,team_id,project_id,title,description,created_by,created_via)VALUES($1,$2,$3,'Secret title','Secret description',$4,'board')",
        [item, team, project, owner],
      );
      const messages: { channel: string; payload: string }[] = [];
      let queries = 0;
      const publish = createWorkItemChangedPublisher(
        {
          query: ((...args: unknown[]) => {
            queries++;
            return Reflect.apply(pool.query, pool, args);
          }) as typeof pool.query,
        },
        {
          publish: async (channel, payload) => {
            messages.push({ channel: String(channel), payload: String(payload) });
            return 1;
          },
        },
      );
      await publish(item, "updated");
      expect(queries).toBe(1);
      expect(
        messages
          .filter((m) => JSON.parse(m.payload).type === "work_item_changed")
          .map((m) => m.channel)
          .sort(),
      ).toEqual([owner, viewer].map((id) => `user:${id}:events`).sort());
      expect(messages.every((m) => !m.payload.includes("Secret"))).toBe(true);
      expect(JSON.parse(messages[0]?.payload ?? "{}")).toMatchObject({
        type: "work_item_changed",
        payload: { work_item_id: item, operation: "updated" },
      });
      messages.length = 0;
      await pool.query("UPDATE work_items SET assignee_kind='person',assignee_user_id=$2 WHERE id=$1", [item, hidden]);
      await publish(item, "updated");
      expect(messages).toHaveLength(6);
      expect(messages.filter((m) => JSON.parse(m.payload).type === "badges_stale")).toHaveLength(3);
    } finally {
      await pool.query("DELETE FROM teams WHERE id=$1", [team]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, viewer, hidden]]);
    }
  });
  test("work-item event sanitizer strips extra data and rejects malformed identifiers and operations", () => {
    const id = crypto.randomUUID();
    expect(
      sanitizeUserEvent({
        type: "work_item_changed",
        payload: { work_item_id: id, operation: "updated", body: "Private" },
      }),
    ).toEqual({ type: "work_item_changed", payload: { work_item_id: id, operation: "updated" } });
    expect(
      sanitizeUserEvent({ type: "work_item_changed", payload: { work_item_id: "invalid", operation: "updated" } }),
    ).toBeNull();
    expect(
      sanitizeUserEvent({ type: "work_item_changed", payload: { work_item_id: id, operation: "private" } }),
    ).toBeNull();
  });
});
