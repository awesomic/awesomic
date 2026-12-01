/**
 * `teams.allowed_image_models` and `teams.allowed_video_models`.
 *
 * Same invariant as migration 271, now proved per category: NULL and the empty
 * array must not both be storable, because the application reads NULL as "no
 * allowlist, run anything" and an empty array is the one value that could be
 * read as "this team may generate nothing".
 *
 * The category-independence tests are the ones that matter most here. Three
 * separate columns exist so that restricting text models does not restrict
 * images, and the deploy case — a team that already configured a text
 * allowlist before this migration ran — must still read as unrestricted for
 * both media categories.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/272-team-allowed-media-models.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/272-team-allowed-media-models.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const describeMigration = DB_AVAILABLE ? describe : describe.skip;

type MediaColumn = "allowed_image_models" | "allowed_video_models";

async function insertTeam(client: PgClient, column: MediaColumn, allowlist: string[] | null): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug, ${column}) VALUES ($1, 'mm', $2, $3)`, [
    id,
    `mm-${id}`,
    allowlist,
  ]);
  return id;
}

describe("272-team-allowed-media-models SQL", () => {
  test("adds a TEXT[] column per media category", () => {
    expect(MIGRATION_SQL).toContain("ADD COLUMN allowed_image_models TEXT[]");
    expect(MIGRATION_SQL).toContain("ADD COLUMN allowed_video_models TEXT[]");
  });

  test("constrains both columns", () => {
    expect(MIGRATION_SQL).toContain("teams_allowed_image_models_check");
    expect(MIGRATION_SQL).toContain("teams_allowed_video_models_check");
  });

  test("uses cardinality, never array_length, to forbid the empty array", () => {
    // array_length('{}', 1) is NULL, and a CHECK treats NULL as satisfied, so
    // an array_length bound silently accepts the empty array it exists to
    // forbid. Migration 271 shipped that bug first; this pins the fix rather
    // than trusting that the next editor remembers why.
    expect(MIGRATION_SQL).toContain("cardinality(allowed_image_models)");
    expect(MIGRATION_SQL).toContain("cardinality(allowed_video_models)");
    expect(MIGRATION_SQL).not.toContain("array_length(allowed_image_models");
    expect(MIGRATION_SQL).not.toContain("array_length(allowed_video_models");
  });

  test("down removes both constraints and both columns", () => {
    expect(MIGRATION_DOWN_SQL).toContain("DROP CONSTRAINT IF EXISTS teams_allowed_image_models_check");
    expect(MIGRATION_DOWN_SQL).toContain("DROP CONSTRAINT IF EXISTS teams_allowed_video_models_check");
    expect(MIGRATION_DOWN_SQL).toContain("DROP COLUMN IF EXISTS allowed_image_models");
    expect(MIGRATION_DOWN_SQL).toContain("DROP COLUMN IF EXISTS allowed_video_models");
  });
});

describeMigration("272-team-allowed-media-models behaviour", () => {
  test("no media allowlist is NULL, and that is the default for an existing team", async () => {
    await withTx(await getTestPool(), async (client) => {
      const id = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'mm', $2)`, [id, `mm-${id}`]);

      const row = await client.query<{
        allowed_image_models: string[] | null;
        allowed_video_models: string[] | null;
      }>(`SELECT allowed_image_models, allowed_video_models FROM teams WHERE id = $1`, [id]);

      expect(row.rows[0]?.allowed_image_models).toBeNull();
      expect(row.rows[0]?.allowed_video_models).toBeNull();
    });
  });

  test("a team that already restricted TEXT models still reads unrestricted for media", async () => {
    await withTx(await getTestPool(), async (client) => {
      // The deploy case. Reading one flat column as the policy for all three
      // categories would forbid every image and video model to exactly the
      // teams that were careful enough to configure a text allowlist.
      const id = randomUUID();
      await client.query(
        `INSERT INTO teams (id, name, slug, allowed_agent_models) VALUES ($1, 'mm', $2, ARRAY['claude-sonnet-5'])`,
        [id, `mm-${id}`],
      );

      const row = await client.query<{
        allowed_agent_models: string[] | null;
        allowed_image_models: string[] | null;
        allowed_video_models: string[] | null;
      }>(`SELECT allowed_agent_models, allowed_image_models, allowed_video_models FROM teams WHERE id = $1`, [id]);

      expect(row.rows[0]?.allowed_agent_models).toEqual(["claude-sonnet-5"]);
      expect(row.rows[0]?.allowed_image_models).toBeNull();
      expect(row.rows[0]?.allowed_video_models).toBeNull();
    });
  });

  test("restricting one media category leaves the other unrestricted", async () => {
    await withTx(await getTestPool(), async (client) => {
      const id = await insertTeam(client, "allowed_video_models", ["google/veo-3.1-lite"]);

      const row = await client.query<{
        allowed_image_models: string[] | null;
        allowed_video_models: string[] | null;
      }>(`SELECT allowed_image_models, allowed_video_models FROM teams WHERE id = $1`, [id]);

      expect(row.rows[0]?.allowed_video_models).toEqual(["google/veo-3.1-lite"]);
      expect(row.rows[0]?.allowed_image_models).toBeNull();
    });
  });

  test("a real media allowlist round-trips as an array of catalog ids", async () => {
    await withTx(await getTestPool(), async (client) => {
      const id = await insertTeam(client, "allowed_image_models", [
        "google/gemini-3.1-flash-image",
        "openai/gpt-5-image-mini",
      ]);

      const row = await client.query<{ allowed_image_models: string[] | null }>(
        `SELECT allowed_image_models FROM teams WHERE id = $1`,
        [id],
      );

      expect(row.rows[0]?.allowed_image_models).toEqual(["google/gemini-3.1-flash-image", "openai/gpt-5-image-mini"]);
    });
  });

  for (const column of ["allowed_image_models", "allowed_video_models"] as const) {
    test(`an EMPTY ${column} allowlist is refused by the database`, async () => {
      await withTx(await getTestPool(), async (client) => {
        await expect(insertTeam(client, column, [])).rejects.toThrow(new RegExp(`teams_${column}_check`));
      });
    });

    test(`a NULL entry inside ${column} is refused`, async () => {
      await withTx(await getTestPool(), async (client) => {
        await expect(
          client.query(`INSERT INTO teams (id, name, slug, ${column}) VALUES ($1, 'mm', $2, ARRAY[NULL]::text[])`, [
            randomUUID(),
            `mm-${randomUUID()}`,
          ]),
        ).rejects.toThrow(new RegExp(`teams_${column}_check`));
      });
    });

    test(`an absurdly long ${column} allowlist is refused`, async () => {
      await withTx(await getTestPool(), async (client) => {
        const tooMany = Array.from({ length: 65 }, (_, index) => `model-${index}`);

        await expect(insertTeam(client, column, tooMany)).rejects.toThrow(new RegExp(`teams_${column}_check`));
      });
    });

    test(`exactly at the ${column} bound is accepted, so the limit is not off by one`, async () => {
      await withTx(await getTestPool(), async (client) => {
        const exactly = Array.from({ length: 64 }, (_, index) => `model-${index}`);
        const id = await insertTeam(client, column, exactly);

        const row = await client.query<{ count: number }>(
          `SELECT array_length(${column}, 1) AS count FROM teams WHERE id = $1`,
          [id],
        );

        expect(Number(row.rows[0]?.count)).toBe(64);
      });
    });
  }
});
