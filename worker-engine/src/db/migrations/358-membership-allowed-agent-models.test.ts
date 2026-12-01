/**
 * `memberships.allowed_agent_models` — one member's narrowing of the team list.
 *
 * Same invariant as `teams.allowed_agent_models` (271): NULL means "no personal
 * restriction" and an empty array must not be storable, so no row can be read
 * as "this member may run nothing" by accident.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/358-membership-allowed-agent-models.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/358-membership-allowed-agent-models.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

async function insertMembership(client: PgClient, allowlist: string[] | null): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'mm', $2)`, [teamId, `mm-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'x', 'mm')`, [
    userId,
    `mm-${userId}@example.test`,
  ]);
  await client.query(
    `INSERT INTO memberships (user_id, team_id, role, allowed_agent_models) VALUES ($1, $2, 'member', $3)`,
    [userId, teamId, allowlist],
  );
  return userId;
}

describe("358-membership-allowed-agent-models SQL", () => {
  test("adds a TEXT[] column on memberships with its own CHECK", () => {
    expect(MIGRATION_SQL).toContain("ADD COLUMN allowed_agent_models TEXT[]");
    expect(MIGRATION_SQL).toContain("memberships_allowed_agent_models_check");
  });

  test("down removes both the constraint and the column", () => {
    expect(MIGRATION_DOWN_SQL).toContain("DROP CONSTRAINT IF EXISTS memberships_allowed_agent_models_check");
    expect(MIGRATION_DOWN_SQL).toContain("DROP COLUMN IF EXISTS allowed_agent_models");
  });
});

describeMigration("358-membership-allowed-agent-models behaviour", () => {
  test("an existing member has no personal restriction", async () => {
    await withTx(await getTestPool(), async (client) => {
      const userId = await insertMembership(client, null);

      const row = await client.query<{ allowed_agent_models: string[] | null }>(
        `SELECT allowed_agent_models FROM memberships WHERE user_id = $1`,
        [userId],
      );

      expect(row.rows[0]?.allowed_agent_models).toBeNull();
    });
  });

  test("a real list round-trips as picker ids", async () => {
    await withTx(await getTestPool(), async (client) => {
      const userId = await insertMembership(client, ["claude-sonnet-5", "gpt-5.6-terra"]);

      const row = await client.query<{ allowed_agent_models: string[] | null }>(
        `SELECT allowed_agent_models FROM memberships WHERE user_id = $1`,
        [userId],
      );

      expect(row.rows[0]?.allowed_agent_models).toEqual(["claude-sonnet-5", "gpt-5.6-terra"]);
    });
  });

  test("an EMPTY list, a NULL entry and a list past the bound are refused", async () => {
    await withTx(await getTestPool(), async (client) => {
      await expect(insertMembership(client, [])).rejects.toThrow(/memberships_allowed_agent_models_check/);
    });
    await withTx(await getTestPool(), async (client) => {
      await expect(insertMembership(client, [null as unknown as string])).rejects.toThrow(
        /memberships_allowed_agent_models_check/,
      );
    });
    await withTx(await getTestPool(), async (client) => {
      const tooMany = Array.from({ length: 65 }, (_, index) => `model-${index}`);
      await expect(insertMembership(client, tooMany)).rejects.toThrow(/memberships_allowed_agent_models_check/);
    });
  });
});
