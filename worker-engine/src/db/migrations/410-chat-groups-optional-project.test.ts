import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";

const reachable = await isDbReachable();
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let db: pg.PoolClient;
let user: string;
let team: string;
let project: string;

describe.skipIf(!reachable)("chat groups optional project migration", () => {
  beforeEach(async () => {
    db = await pool.connect();
    await db.query("BEGIN");
    [user, team, project] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query("INSERT INTO users (id,email) VALUES ($1,$2)", [user, `${user}@example.test`]);
    await db.query("INSERT INTO teams (id,name,slug) VALUES ($1::uuid,'Fixture',$1::text)", [team]);
    await db.query("INSERT INTO projects (id,team_id,name,slug) VALUES ($1::uuid,$2,'Fixture',$1::text)", [
      project,
      team,
    ]);
  });
  afterEach(async () => {
    await db.query("ROLLBACK");
    db.release();
  });
  afterAll(() => pool.end());

  test("a live group needs no project, while a DM still cannot carry one", async () => {
    const group = randomUUID();
    await db.query(
      "INSERT INTO tasks (id,team_id,created_by,title,kind,last_activity_at) VALUES ($1,$2,$3,'Launch','group_chat',now())",
      [group, team, user],
    );
    expect((await db.query("SELECT project_id,archived_at FROM tasks WHERE id=$1", [group])).rows[0]).toEqual({
      project_id: null,
      archived_at: null,
    });
    await db.query("SAVEPOINT dm");
    await expect(
      db.query(
        "INSERT INTO tasks (team_id,project_id,created_by,kind,dm_key,last_activity_at) VALUES ($1,$2,$3,'dm',$4,now())",
        [team, project, user, `${user}:${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ constraint: "tasks_kind_project_check" });
    await db.query("ROLLBACK TO SAVEPOINT dm");
  });

  test("deleting a connected project keeps the group live and disconnected", async () => {
    const group = randomUUID();
    await db.query(
      "INSERT INTO tasks (id,team_id,project_id,created_by,title,kind,last_activity_at) VALUES ($1,$2,$3,$4,'Launch','group_chat',now())",
      [group, team, project, user],
    );
    await db.query("DELETE FROM projects WHERE id=$1", [project]);
    expect((await db.query("SELECT project_id,archived_at FROM tasks WHERE id=$1", [group])).rows[0]).toEqual({
      project_id: null,
      archived_at: null,
    });
  });
});
