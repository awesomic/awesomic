/**
 * `teams.allowed_agent_models`.
 *
 * The constraint is the point of this migration, not the column: NULL and an
 * empty array must not both be storable, because the application reads NULL as
 * "no allowlist, run anything" and an empty array would be the one value that
 * could be read as "this team may run nothing". Forbidding it in the database
 * means no future writer can create that row by accident.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/271-team-allowed-agent-models.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/271-team-allowed-agent-models.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

async function insertTeam(client: PgClient, allowlist: string[] | null): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug, allowed_agent_models) VALUES ($1, 'am', $2, $3)`, [
    id,
    `am-${id}`,
    allowlist,
  ]);
  return id;
}

describe("271-team-allowed-agent-models SQL", () => {
  test("adds a TEXT[] column on teams, the sibling of domain_allowlist", () => {
    expect(MIGRATION_SQL).toContain("ADD COLUMN allowed_agent_models TEXT[]");
    expect(MIGRATION_SQL).toContain("teams_allowed_agent_models_check");
  });

  test("down removes both the constraint and the column", () => {
    expect(MIGRATION_DOWN_SQL).toContain("DROP CONSTRAINT IF EXISTS teams_allowed_agent_models_check");
    expect(MIGRATION_DOWN_SQL).toContain("DROP COLUMN IF EXISTS allowed_agent_models");
  });
});

describeMigration("271-team-allowed-agent-models behaviour", () => {
  test("no allowlist is NULL, and that is the default for an existing team", async () => {
    await withTx(await getTestPool(), async (client) => {
      const id = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'am', $2)`, [id, `am-${id}`]);

      const row = await client.query<{ allowed_agent_models: string[] | null }>(
        `SELECT allowed_agent_models FROM teams WHERE id = $1`,
        [id],
      );

      expect(row.rows[0]?.allowed_agent_models).toBeNull();
    });
  });

  test("a real allowlist round-trips as an array of picker ids", async () => {
    await withTx(await getTestPool(), async (client) => {
      const id = await insertTeam(client, ["claude-sonnet-5", "cursor/gemini-3.7-flash-high"]);

      const row = await client.query<{ allowed_agent_models: string[] | null }>(
        `SELECT allowed_agent_models FROM teams WHERE id = $1`,
        [id],
      );

      expect(row.rows[0]?.allowed_agent_models).toEqual(["claude-sonnet-5", "cursor/gemini-3.7-flash-high"]);
    });
  });

  test("an EMPTY allowlist is refused by the database", async () => {
    await withTx(await getTestPool(), async (client) => {
      // The invariant. Clearing an allowlist has to write NULL; an empty array
      // is the one state that could be read as "this team may run nothing",
      // which would be an outage rather than a permissive default.
      await expect(insertTeam(client, [])).rejects.toThrow(/teams_allowed_agent_models_check/);
    });
  });

  test("a NULL entry inside the array is refused", async () => {
    await withTx(await getTestPool(), async (client) => {
      await expect(
        client.query(
          `INSERT INTO teams (id, name, slug, allowed_agent_models) VALUES ($1, 'am', $2, ARRAY[NULL]::text[])`,
          [randomUUID(), `am-${randomUUID()}`],
        ),
      ).rejects.toThrow(/teams_allowed_agent_models_check/);
    });
  });

  test("an absurdly long allowlist is refused", async () => {
    await withTx(await getTestPool(), async (client) => {
      // The catalog is tens of models, not thousands. A bound here keeps a
      // runaway writer from turning a team setting into an unbounded blob.
      const tooMany = Array.from({ length: 65 }, (_, index) => `model-${index}`);

      await expect(insertTeam(client, tooMany)).rejects.toThrow(/teams_allowed_agent_models_check/);
    });
  });

  test("exactly at the bound is accepted, so the limit is not off by one", async () => {
    await withTx(await getTestPool(), async (client) => {
      const exactly = Array.from({ length: 64 }, (_, index) => `model-${index}`);
      const id = await insertTeam(client, exactly);

      const row = await client.query<{ count: number }>(
        `SELECT array_length(allowed_agent_models, 1) AS count FROM teams WHERE id = $1`,
        [id],
      );

      expect(Number(row.rows[0]?.count)).toBe(64);
    });
  });
});
