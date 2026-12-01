import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/249-tasks-engine.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/249-tasks-engine.down.sql").text();
const DB_REACHABLE = await isDbReachable();

// Minimal stand-in for the real tasks table, enough to hang the engine column
// and its immutability trigger off. The real table is created by 006-tasks.sql.
const MINIMAL_TASKS = `
  CREATE TABLE tasks (
    id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title  TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft'
  );
`;

describe("249-tasks-engine migration", () => {
  test("adds an immutable classic|thin engine column defaulting to classic", () => {
    expect(MIGRATION_SQL).toContain("ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT 'classic'");
    expect(MIGRATION_SQL).toContain("CHECK (engine IN ('classic', 'thin'))");
    // Immutability is enforced in the DB, not just the app layer.
    expect(MIGRATION_SQL).toMatch(/BEFORE UPDATE OF engine ON tasks/);
    expect(MIGRATION_SQL).toContain("TASK_ENGINE_IMMUTABLE");
    expect(MIGRATION_DOWN_SQL).toContain("DROP TRIGGER IF EXISTS trg_tasks_engine_immutable");
    expect(MIGRATION_DOWN_SQL).toContain("ALTER TABLE tasks DROP COLUMN IF EXISTS engine");
  });

  test.skipIf(!DB_REACHABLE)(
    "defaults to classic, rejects bad values, fails closed on engine flip, rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `tasks_engine_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query(MINIMAL_TASKS);
        await client.query(MIGRATION_SQL);

        // Run a query expected to fail without poisoning the outer transaction:
        // a failed statement aborts the tx, so isolate each in a savepoint.
        const expectFail = async (sql: string, params: unknown[], match: RegExp) => {
          await client.query("SAVEPOINT sp");
          await expect(client.query(sql, params)).rejects.toThrow(match);
          await client.query("ROLLBACK TO SAVEPOINT sp");
        };

        // Default is classic; existing rows are backfilled by the column default.
        const classic = await client.query<{ id: string; engine: string }>(
          `INSERT INTO tasks (title) VALUES ('a') RETURNING id, engine`,
        );
        expect(classic.rows[0]?.engine).toBe("classic");
        const classicId = classic.rows[0]?.id;
        if (!classicId) throw new Error("classic task fixture was not inserted");

        // thin is an explicit, accepted value.
        const thin = await client.query<{ id: string; engine: string }>(
          `INSERT INTO tasks (title, engine) VALUES ('b', 'thin') RETURNING id, engine`,
        );
        expect(thin.rows[0]?.engine).toBe("thin");

        // CHECK rejects anything outside the closed set.
        await expectFail(`INSERT INTO tasks (title, engine) VALUES ('c', 'bogus')`, [], /./);

        // Non-engine updates are unaffected.
        await client.query(`UPDATE tasks SET status = 'running' WHERE id = $1`, [classicId]);

        // Flipping engine fails closed with the named error.
        await expectFail(`UPDATE tasks SET engine = 'thin' WHERE id = $1`, [classicId], /TASK_ENGINE_IMMUTABLE/);

        // A no-op write of the same value is allowed (IS DISTINCT FROM is false).
        await client.query(`UPDATE tasks SET engine = 'classic' WHERE id = $1`, [classicId]);

        await client.query(MIGRATION_DOWN_SQL);
        const cols = await client.query<{ present: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.columns
              WHERE table_schema = $1 AND table_name = 'tasks' AND column_name = 'engine'
           ) AS present`,
          [schema],
        );
        expect(cols.rows[0]?.present).toBe(false);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );

  test.skipIf(!DB_REACHABLE)("live trg_tasks_engine_immutable rejects an engine flip on public.tasks", async () => {
    await withTx(await getTestPool(), async (client) => {
      const trigger = await client.query<{ present: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM pg_trigger
            WHERE tgrelid = 'public.tasks'::regclass
              AND tgname = 'trg_tasks_engine_immutable'
              AND NOT tgisinternal
         ) AS present`,
      );
      expect(trigger.rows[0]?.present).toBe(true);

      const taskId = randomUUID();
      const inserted = await client.query<{ engine: string }>(
        `INSERT INTO public.tasks (id, title) VALUES ($1, 'tasks engine live trigger') RETURNING engine`,
        [taskId],
      );
      expect(inserted.rows[0]?.engine).toBe("classic");

      await client.query("SAVEPOINT invalid_engine");
      await expect(
        client.query(`INSERT INTO public.tasks (id, title, engine) VALUES ($1, 'invalid tasks engine', 'bogus')`, [
          randomUUID(),
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      await client.query("ROLLBACK TO SAVEPOINT invalid_engine");

      await expect(client.query(`UPDATE public.tasks SET engine = 'thin' WHERE id = $1`, [taskId])).rejects.toThrow(
        /TASK_ENGINE_IMMUTABLE/,
      );
    });
  });
});
