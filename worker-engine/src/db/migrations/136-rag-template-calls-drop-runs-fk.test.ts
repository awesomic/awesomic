import { beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgPool, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/136-rag-template-calls-drop-runs-fk.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/136-rag-template-calls-drop-runs-fk.down.sql").text();
const SOURCE_063_SQL = await Bun.file("src/db/migrations/063-template-embeddings.sql").text();
const DB_AVAILABLE = await isDbReachable();

describe("136-rag-template-calls-drop-runs-fk migration", () => {
  test("drops the runs FK so V2 session ids can be used as run_id (idempotent)", () => {
    expect(MIGRATION_SQL).toContain(
      "ALTER TABLE rag_template_calls DROP CONSTRAINT IF EXISTS rag_template_calls_run_id_fkey;",
    );
  });

  test("ships a rollback companion that re-adds the runs FK", () => {
    expect(MIGRATION_DOWN_SQL).toContain("ADD CONSTRAINT rag_template_calls_run_id_fkey");
    expect(MIGRATION_DOWN_SQL).toContain("FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE");
  });

  // No-DB drift guard that DOES run in CI (the behavioral suite below is skipped
  // when no Postgres is reachable). `DROP CONSTRAINT IF EXISTS` is a silent no-op if
  // the name is wrong, so pin that the dropped name is the one Postgres auto-derives
  // from 063's column-level FK: an UNNAMED `run_id … REFERENCES runs(id)` becomes
  // `<table>_<column>_fkey` = rag_template_calls_run_id_fkey. If 063 ever names the
  // FK explicitly (changing the auto-name) or 136 targets a different name, this fails.
  test("136 drops exactly the auto-named FK that 063 creates (constraint-name drift guard)", () => {
    expect(SOURCE_063_SQL).toMatch(/run_id\s+UUID NOT NULL REFERENCES runs\(id\)/);
    expect(SOURCE_063_SQL).not.toMatch(/CONSTRAINT\s+\w+\s+FOREIGN KEY\s*\(\s*run_id\s*\)/i);
    expect(MIGRATION_SQL).toContain("rag_template_calls_run_id_fkey");
  });
});

// Behavioral guard — runs ONLY when a Postgres is reachable (locally, or in CI if a
// Postgres service is ever wired; `isDbReachable()` self-skips otherwise). getTestPool
// runs all migrations, so 136 is applied; this proves the ACTUAL runtime fix — a run_id
// that is NOT a runs.id (V2 passes an agent_sessions.id) can be stored. The no-DB drift
// guard above is what protects the constraint name on every PR.
describe.skipIf(!DB_AVAILABLE)("136 — rag_template_calls accepts a run_id absent from runs (V2)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("INSERT with a run_id that has no runs row succeeds (FK truly dropped)", async () => {
    await withTx(pool, async (client) => {
      const runId = crypto.randomUUID(); // a V2 agent_sessions.id has no matching runs row
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO rag_template_calls (run_id, role, phase, query, status)
         VALUES ($1::uuid, 'agent', 'ui_design', 'q', 'ok') RETURNING id`,
        [runId],
      );
      expect(rows[0]?.id).toBeTruthy();
    });
  });

  test("run_id stays NOT NULL (grouping key is still required)", async () => {
    await expect(
      pool.query(
        `INSERT INTO rag_template_calls (run_id, role, phase, query, status)
         VALUES (NULL, 'agent', 'ui_design', 'q', 'ok')`,
      ),
    ).rejects.toThrow();
  });
});
