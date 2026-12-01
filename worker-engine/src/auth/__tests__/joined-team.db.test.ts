import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { adoptJoinedTeam } from "../joined-team.ts";

const USER = "00000000-0000-0000-0000-000000000001";
const PERSONAL = "00000000-0000-0000-0000-000000000002";
const JOINED = "00000000-0000-0000-0000-000000000003";
const OTHER = "00000000-0000-0000-0000-000000000004";
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
  connectionTimeoutMillis: 3000,
});

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("adopting a joined team's workspace", () => {
  // Connection-local tables exercise PostgreSQL's real conditional UPDATE without
  // migrations, shared test cleanup, or access to another suite's application rows.
  beforeAll(async () => {
    await client.connect();
    await client.query(`
    CREATE TEMP TABLE users (id uuid PRIMARY KEY, team_id uuid);
    CREATE TEMP TABLE teams (id uuid PRIMARY KEY, slug text);
    CREATE TEMP TABLE memberships (user_id uuid, team_id uuid, role text, PRIMARY KEY (user_id, team_id));
  `);
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await client.query("TRUNCATE pg_temp.memberships, pg_temp.users, pg_temp.teams");
    await client.query("INSERT INTO users VALUES ($1, $2)", [USER, PERSONAL]);
    await client.query("INSERT INTO teams VALUES ($1, $2), ($3, 'joined'), ($4, 'existing-organization')", [
      PERSONAL,
      `personal-${USER}`,
      JOINED,
      OTHER,
    ]);
    await client.query("INSERT INTO memberships VALUES ($1, $2, 'owner'), ($1, $3, 'member')", [
      USER,
      PERSONAL,
      JOINED,
    ]);
  });
  async function primaryTeam() {
    return (await client.query("SELECT team_id FROM users WHERE id = $1", [USER])).rows[0].team_id;
  }

  test("promotes the signup personal workspace and retains both memberships", async () => {
    await adoptJoinedTeam(client, USER, JOINED);
    expect(await primaryTeam()).toBe(JOINED);
    expect((await client.query("SELECT count(*)::int AS count FROM memberships")).rows[0].count).toBe(2);
  });
  test("assigns a joined team when no primary team exists", async () => {
    await client.query("UPDATE users SET team_id = NULL");
    await adoptJoinedTeam(client, USER, JOINED);
    expect(await primaryTeam()).toBe(JOINED);
  });
  test("preserves an existing organization", async () => {
    await client.query("UPDATE users SET team_id = $1", [OTHER]);
    await adoptJoinedTeam(client, USER, JOINED);
    expect(await primaryTeam()).toBe(OTHER);
  });
  test("does not select a team without membership", async () => {
    await adoptJoinedTeam(client, USER, OTHER);
    expect(await primaryTeam()).toBe(PERSONAL);
  });
  test("does not promote another user's personal-looking team", async () => {
    await client.query("UPDATE teams SET slug = $1 WHERE id = $2", [`personal-${OTHER}`, PERSONAL]);
    await adoptJoinedTeam(client, USER, JOINED);
    expect(await primaryTeam()).toBe(PERSONAL);
  });
  test("requires ownership of the user's personal team", async () => {
    await client.query("UPDATE memberships SET role = 'member' WHERE team_id = $1", [PERSONAL]);
    await adoptJoinedTeam(client, USER, JOINED);
    expect(await primaryTeam()).toBe(PERSONAL);
  });
  test("repeated adoption is stable and a later organization cannot replace it", async () => {
    await client.query("INSERT INTO memberships VALUES ($1, $2, 'member')", [USER, OTHER]);
    await adoptJoinedTeam(client, USER, JOINED);
    await adoptJoinedTeam(client, USER, JOINED);
    await adoptJoinedTeam(client, USER, OTHER);
    expect(await primaryTeam()).toBe(JOINED);
  });
});
