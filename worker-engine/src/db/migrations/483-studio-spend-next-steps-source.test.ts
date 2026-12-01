import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { STUDIO_DIRECT_SPEND_SOURCES } from "../../monitoring/studio-provider-spend.ts";

const up = await Bun.file("src/db/migrations/483-studio-spend-next-steps-source.sql").text();
const down = await Bun.file("src/db/migrations/483-studio-spend-next-steps-source.down.sql").text();
const DB_REACHABLE = await isDbReachable();

/** The list migration 442 created. */
const BASE_SOURCES = [
  "brief_planner",
  "memory_refresh",
  "safety_screen",
  "chat_title",
  "chat_recap",
  "compaction",
  "video_review",
  "design_md",
];

/** The ledger as 442 left it, optionally already widened by a sibling migration (#5086's `human_task_type`). */
function ledger(sources: readonly string[]): string {
  const list = sources.map((source) => `'${source}'`).join(", ");
  return `CREATE TABLE studio_provider_spend (
  source TEXT NOT NULL CHECK (source IN (${list})),
  cost_usd NUMERIC(12, 6) NOT NULL
)`;
}

/** The ledger after #5086's own rebuild, which writes the list back as an array literal. */
function ledgerRebuiltBy5086(sources: readonly string[]): string {
  return `CREATE TABLE studio_provider_spend (
  source TEXT NOT NULL,
  cost_usd NUMERIC(12, 6) NOT NULL,
  CONSTRAINT studio_provider_spend_source_check CHECK (source = ANY ('{${sources.join(",")}}'::text[]))
)`;
}

/** The read #5086 does on the constraint: every quoted word of its deparsed form. */
const READ_LIKE_5086 = `SELECT array_agg(DISTINCT value ORDER BY value) AS sources
  FROM pg_constraint c,
       LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS found(match),
       LATERAL (SELECT found.match[1] AS value) v
 WHERE c.conname = 'studio_provider_spend_source_check'
   AND c.conrelid = to_regclass('studio_provider_spend')`;

/** #5086's rebuild (its migration 466), as written there: read every quoted word, add one, write an array literal. */
const REBUILD_LIKE_5086 = `DO $$
DECLARE
  sources TEXT[];
BEGIN
  SELECT array_agg(DISTINCT value ORDER BY value)
    INTO sources
    FROM pg_constraint c,
         LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS found(match),
         LATERAL (SELECT found.match[1] AS value) v
   WHERE c.conname = 'studio_provider_spend_source_check'
     AND c.conrelid = to_regclass('studio_provider_spend');
  IF sources IS NULL OR 'human_task_type' = ANY (sources) THEN
    RETURN;
  END IF;
  sources := array_append(sources, 'human_task_type');
  ALTER TABLE studio_provider_spend DROP CONSTRAINT studio_provider_spend_source_check;
  EXECUTE format(
    'ALTER TABLE studio_provider_spend ADD CONSTRAINT studio_provider_spend_source_check CHECK (source = ANY (%L::text[]))',
    sources
  );
END $$`;

describe("483 studio spend next-steps source migration", () => {
  test("widens the live constraint instead of restating the list", () => {
    expect(up).toContain("'next_steps'");
    expect(up).toContain("pg_get_constraintdef");
    // A fixed list here is what dropped `human_task_type`: no source other than the new one is spelled out.
    for (const source of [...BASE_SOURCES, "human_task_type"]) expect(up).not.toContain(`'${source}'`);
    expect(down).not.toContain("'next_steps',");
    expect(down).toContain("array_remove(sources, 'next_steps')");
  });

  test("the recorder's direct sources are all in the list the migration produces", () => {
    for (const source of STUDIO_DIRECT_SPEND_SOURCES) {
      expect([...BASE_SOURCES, "human_task_type", "next_steps"]).toContain(source);
    }
  });

  test.skipIf(!DB_REACHABLE)("accepts next_steps after up, refuses it after down, and round-trips", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `spend_483_${randomUUID().replaceAll("-", "")}`;
    const insert = "INSERT INTO studio_provider_spend (source, cost_usd) VALUES ('next_steps', 0.001)";
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(ledger(BASE_SOURCES));
      await client.query("SAVEPOINT before_up");
      await expect(client.query(insert)).rejects.toThrow(/studio_provider_spend_source_check/);
      await client.query("ROLLBACK TO SAVEPOINT before_up");

      await client.query(up);
      await client.query(insert);
      await client.query(down);
      expect((await client.query("SELECT 1 FROM studio_provider_spend")).rowCount).toBe(0);
      await client.query("SAVEPOINT after_down");
      await expect(client.query(insert)).rejects.toThrow(/studio_provider_spend_source_check/);
      await client.query("ROLLBACK TO SAVEPOINT after_down");
      await client.query(up);
      await client.query(insert);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test.skipIf(!DB_REACHABLE)(
    "keeps every source main allows, human_task_type included, through up and down",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `spend_483_${randomUUID().replaceAll("-", "")}`;
      const accepted = async (source: string): Promise<boolean> => {
        await client.query("SAVEPOINT probe");
        try {
          await client.query("INSERT INTO studio_provider_spend (source, cost_usd) VALUES ($1, 0.001)", [source]);
          return true;
        } catch {
          return false;
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT probe");
        }
      };
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        // #5086's migration ran first: the ledger already allows `human_task_type`.
        await client.query(ledger([...BASE_SOURCES, "human_task_type"]));

        await client.query(up);
        for (const source of [...BASE_SOURCES, "human_task_type", "next_steps"]) {
          expect(await accepted(source)).toBe(true);
        }
        expect(await accepted("other")).toBe(false);

        await client.query(down);
        for (const source of [...BASE_SOURCES, "human_task_type"]) expect(await accepted(source)).toBe(true);
        expect(await accepted("next_steps")).toBe(false);
        expect(await accepted("other")).toBe(false);

        // Up again: the rebuilt list is read back whole.
        await client.query(up);
        expect(await accepted("human_task_type")).toBe(true);
        expect(await accepted("next_steps")).toBe(true);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "reads a constraint #5086 rebuilt as an array literal, and leaves one #5086 can read",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `spend_483_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        await client.query(ledgerRebuiltBy5086([...BASE_SOURCES, "human_task_type"]));

        await client.query(up);
        // #5086's own reader still sees every value, so a #5086 that runs after this keeps next_steps.
        expect((await client.query(READ_LIKE_5086)).rows[0].sources).toEqual(
          [...BASE_SOURCES, "human_task_type", "next_steps"].sort(),
        );

        await client.query(down);
        expect((await client.query(READ_LIKE_5086)).rows[0].sources).toEqual(
          [...BASE_SOURCES, "human_task_type"].sort(),
        );
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );

  test.skipIf(!DB_REACHABLE)(
    "is safe in either order with #5086's migration, on the ledger as main's migrations leave it",
    async () => {
      const pool = await getTestPool();
      for (const order of ["ours first", "theirs first"] as const) {
        const client = await pool.connect();
        const schema = `spend_483_${randomUUID().replaceAll("-", "")}`;
        const accepts = async (source: string): Promise<boolean> => {
          await client.query("SAVEPOINT probe");
          try {
            await client.query("INSERT INTO studio_provider_spend (source, cost_usd) VALUES ($1, 0.001)", [source]);
            return true;
          } catch {
            return false;
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT probe");
          }
        };
        try {
          await client.query("BEGIN");
          await client.query(`CREATE SCHEMA ${schema}`);
          await client.query(`SET LOCAL search_path TO ${schema}, public`);
          // Main's migrations through 465 leave the list exactly as migration 442 created it.
          await client.query(ledger(BASE_SOURCES));
          if (order === "ours first") {
            await client.query(up);
            await client.query(REBUILD_LIKE_5086);
          } else {
            await client.query(REBUILD_LIKE_5086);
            await client.query(up);
          }
          for (const source of [...BASE_SOURCES, "human_task_type", "next_steps"])
            expect(await accepts(source)).toBe(true);
          expect(await accepts("other")).toBe(false);
          // Down removes only ours, whichever order they ran in.
          await client.query(down);
          for (const source of [...BASE_SOURCES, "human_task_type"]) expect(await accepts(source)).toBe(true);
          expect(await accepts("next_steps")).toBe(false);
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      }
    },
  );
});
