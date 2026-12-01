/**
 * An owner is never limited by a member model list — at read time, not only on write.
 *
 * The member write clears an owner's list, but a row written before that rule
 * existed can still hold one. Each reader ignores the list when the row's role is
 * `owner`, so those owners run the team's models without a data migration. The
 * same stored list on a plain member still limits them, which is the other half
 * of the proof: the select keys on the role, not on the list.
 *
 * Decided in SQL, so proved against real PostgreSQL (temp tables on one
 * connection; no real rows are touched).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { readTeamModelAllowlist, readTeamModelAllowlistForTeam } from "../team-model-allowlist.ts";

const OWNER = "30000000-0000-0000-0000-000000000001";
const MEMBER = "30000000-0000-0000-0000-000000000002";
const TEAM = "30000000-0000-0000-0000-000000000010";
const STALE_LIST = ["claude-sonnet-5-5"];

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
  max: 1,
  idleTimeoutMillis: 0,
  connectionTimeoutMillis: 3000,
});
const DB_AVAILABLE = await isDbReachable();

async function seed(teamList: string[] | null): Promise<void> {
  await pool.query("INSERT INTO teams (id, allowed_agent_models) VALUES ($1, $2)", [TEAM, teamList]);
  await pool.query("INSERT INTO users (id, team_id, name, email) VALUES ($1, $3, 'O', 'o@t'), ($2, $3, 'M', 'm@t')", [
    OWNER,
    MEMBER,
    TEAM,
  ]);
  // Both rows hold the SAME stored list; only the role differs.
  await pool.query(
    `INSERT INTO memberships (user_id, team_id, role, allowed_agent_models) VALUES
       ($1, $3, 'owner', $4), ($2, $3, 'member', $4)`,
    [OWNER, MEMBER, TEAM, STALE_LIST],
  );
}

describe.skipIf(!DB_AVAILABLE)("an owner's stored member list is ignored by every reader", () => {
  beforeAll(async () => {
    await pool.query(`
      CREATE TEMP TABLE teams (id uuid PRIMARY KEY, allowed_agent_models text[]);
      CREATE TEMP TABLE users (
        id uuid PRIMARY KEY, team_id uuid, name text, email text, avatar_url text, role text DEFAULT 'user', job_title text,
        -- The allowlist read carries the trial's paid check, which compares the
        -- person's subscription with the customer's id on the same account.
        stripe_customer_id text
      );
      CREATE TEMP TABLE team_groups (id uuid PRIMARY KEY, team_id uuid, name text);
      CREATE TEMP TABLE tasks (id uuid PRIMARY KEY, created_by uuid, assigned_to uuid, created_at timestamptz DEFAULT now(), kind TEXT DEFAULT 'agent');
      CREATE TEMP TABLE memberships (
        user_id uuid, team_id uuid, role text, created_at timestamptz DEFAULT now(), allowed_agent_models text[],
        spend_limit_usd numeric, spend_limit_since timestamptz, group_id uuid
      );
    `);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE pg_temp.teams, pg_temp.users, pg_temp.memberships");
  });

  describe("on a team with no team list", () => {
    test("the actor read: the owner runs everything, the member only their list", async () => {
      await seed(null);
      expect(await readTeamModelAllowlist(pool as never, OWNER)).toBeNull();
      expect(await readTeamModelAllowlist(pool as never, MEMBER)).toEqual(STALE_LIST);
    });

    test("the team-keyed read: the owner runs everything, the member only their list", async () => {
      await seed(null);
      expect(await readTeamModelAllowlistForTeam(pool as never, TEAM, OWNER)).toBeNull();
      expect(await readTeamModelAllowlistForTeam(pool as never, TEAM, MEMBER)).toEqual(STALE_LIST);
    });
  });

  describe("on a team that limits its models", () => {
    const TEAM_LIST = ["claude-sonnet-5-5", "gpt-6.1-sol"];

    test("the owner gets the whole team list; the member is narrowed to their own", async () => {
      await seed(TEAM_LIST);
      expect(await readTeamModelAllowlist(pool as never, OWNER)).toEqual(TEAM_LIST);
      expect(await readTeamModelAllowlistForTeam(pool as never, TEAM, OWNER)).toEqual(TEAM_LIST);
      expect(await readTeamModelAllowlist(pool as never, MEMBER)).toEqual(STALE_LIST);
      expect(await readTeamModelAllowlistForTeam(pool as never, TEAM, MEMBER)).toEqual(STALE_LIST);
    });
  });

  test("the team roster shows no list for the owner and the stored list for the member", async () => {
    await seed(null);
    const { createTeamHandlers } = await import("@/api/routes/teams.ts");
    const ctx: AuthContext = {
      userId: OWNER,
      email: "o@t",
      name: "O",
      userRole: "user",
      sessionToken: "token",
      teamId: TEAM,
      teamName: "Team",
      teamRole: "owner",
    };
    const res = await createTeamHandlers(pool as never).handleListMembers(new Request("http://test"), ctx, TEAM);
    const { members } = (await res.json()) as { members: { id: string; allowed_agent_models: unknown }[] };
    const byId = Object.fromEntries(members.map((m) => [m.id, m.allowed_agent_models]));
    expect(byId).toEqual({ [OWNER]: null, [MEMBER]: STALE_LIST });
  });

  test("demoting an owner who still holds a stored list leaves the new member unlimited, as the roster showed", async () => {
    await seed(null);
    const { createTeamSettingsHandlers } = await import("@/api/routes/team-settings.ts");
    const otherOwner: AuthContext = {
      userId: "30000000-0000-0000-0000-000000000003",
      email: "o2@t",
      name: "O2",
      userRole: "user",
      sessionToken: "token",
      teamId: TEAM,
      teamName: "Team",
      teamRole: "owner",
    };
    const demote = new Request(`http://test/teams/members/${OWNER}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    });
    await createTeamSettingsHandlers(pool as never).handleUpdateMember(demote, otherOwner, OWNER);

    expect(await readTeamModelAllowlist(pool as never, OWNER)).toBeNull();
    // Only the demoted owner's row changes; a member's own list is untouched.
    expect(await readTeamModelAllowlist(pool as never, MEMBER)).toEqual(STALE_LIST);
  });
});
