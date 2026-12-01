import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { PROVIDER_OPERATIONAL_FAILURE_KINDS } from "@/agent/providers/normalized-event.ts";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";
import { getColumnsByName } from "./migration-test-helpers.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/185-agent-session-provider-health.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/185-agent-session-provider-health.down.sql").text();
const DB_AVAILABLE = await isDbReachable();

describe("185-agent-session-provider-health migration", () => {
  test("adds exactly two nullable observation fields without a default or backfill", () => {
    expect(MIGRATION_SQL).toContain("provider_observed_at timestamptz");
    expect(MIGRATION_SQL).toContain("provider_operational_failure_kind text");
    expect(MIGRATION_SQL).not.toMatch(/\bDEFAULT\b/i);
    expect(MIGRATION_SQL).not.toMatch(/\bUPDATE\s+agent_sessions\b/i);
  });

  test("adds the query-plan-backed partial cooldown ordering index", () => {
    expect(MIGRATION_SQL).toContain("agent_sessions_cursor_provider_observed_idx");
    expect(MIGRATION_SQL).toContain("(provider_observed_at DESC, id DESC)");
    expect(MIGRATION_SQL).toContain("WHERE provider = 'cursor' AND provider_observed_at IS NOT NULL");
  });

  test("pins the trusted operational failure allowlist and requires an observation timestamp", () => {
    for (const kind of PROVIDER_OPERATIONAL_FAILURE_KINDS) expect(MIGRATION_SQL).toContain(`'${kind}'`);
    const allowlistConstraint = MIGRATION_SQL.slice(
      MIGRATION_SQL.indexOf("agent_sessions_provider_operational_failure_kind_check"),
      MIGRATION_SQL.indexOf("agent_sessions_provider_observation_consistency_check"),
    );
    const quotedKinds = [...allowlistConstraint.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
    expect(new Set(quotedKinds)).toEqual(new Set(PROVIDER_OPERATIONAL_FAILURE_KINDS));
    expect(MIGRATION_SQL).toContain(
      "provider_operational_failure_kind IS NULL\n      OR provider_observed_at IS NOT NULL",
    );
  });

  test("down migration removes the index and constraints before the observation columns", () => {
    const indexDrop = MIGRATION_DOWN_SQL.indexOf("DROP INDEX IF EXISTS agent_sessions_cursor_provider_observed_idx");
    const constraintDrop = MIGRATION_DOWN_SQL.indexOf(
      "DROP CONSTRAINT IF EXISTS agent_sessions_provider_observation_consistency_check",
    );
    const failureKindDrop = MIGRATION_DOWN_SQL.indexOf("DROP COLUMN IF EXISTS provider_operational_failure_kind");
    const observedAtDrop = MIGRATION_DOWN_SQL.indexOf("DROP COLUMN IF EXISTS provider_observed_at");

    expect(indexDrop).toBeGreaterThanOrEqual(0);
    expect(constraintDrop).toBeGreaterThan(indexDrop);
    expect(failureKindDrop).toBeGreaterThan(constraintDrop);
    expect(observedAtDrop).toBeGreaterThan(failureKindDrop);
  });

  test.skipIf(!DB_AVAILABLE)(
    "live schema accepts unobserved and healthy rows but rejects invalid observations",
    async () => {
      const pool = await getTestPool();
      const columns = await getColumnsByName(pool, "agent_sessions");
      expect(columns.get("provider_observed_at")).toEqual({
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      });
      expect(columns.get("provider_operational_failure_kind")).toEqual({ data_type: "text", is_nullable: "YES" });
      const index = await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'agent_sessions'
          AND indexname = 'agent_sessions_cursor_provider_observed_idx'`,
      );
      expect(index.rows[0]?.indexdef).toContain("(provider_observed_at DESC, id DESC)");
      expect(index.rows[0]?.indexdef).toContain("provider = 'cursor'::text");

      const allowlist = await pool.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition
           FROM pg_constraint
          WHERE conrelid = 'public.agent_sessions'::regclass
            AND conname = 'agent_sessions_provider_operational_failure_kind_check'`,
      );
      expect(allowlist.rows).toHaveLength(1);
      const liveKinds = [...(allowlist.rows[0]?.definition ?? "").matchAll(/'([a-z_]+)'(?:::text)?/g)].map(
        (match) => match[1],
      );
      expect(new Set(liveKinds)).toEqual(new Set(PROVIDER_OPERATIONAL_FAILURE_KINDS));

      await withTx(pool, async (client) => {
        const taskId = randomUUID();
        const sessionId = randomUUID();
        await client.query(`INSERT INTO tasks (id, title) VALUES ($1, 'provider health migration')`, [taskId]);
        await client.query(
          `INSERT INTO agent_sessions
           (id, task_id, provider, cwd_path, provider_observed_at, provider_operational_failure_kind)
         VALUES ($1, $2, 'cursor', '/tmp', NULL, NULL)`,
          [sessionId, taskId],
        );
        await client.query(
          `UPDATE agent_sessions
            SET provider_observed_at = now(), provider_operational_failure_kind = NULL
          WHERE id = $1`,
          [sessionId],
        );

        for (const [index, invalid] of ["quota", "model_error"].entries()) {
          const savepoint = `invalid_kind_${index}`;
          await client.query(`SAVEPOINT ${savepoint}`);
          await expect(
            client.query(
              `UPDATE agent_sessions
                SET provider_observed_at = now(), provider_operational_failure_kind = $2
              WHERE id = $1`,
              [sessionId, invalid],
            ),
          ).rejects.toMatchObject({ code: "23514" });
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        }
        await client.query("SAVEPOINT missing_observation");
        await expect(
          client.query(
            `UPDATE agent_sessions
              SET provider_observed_at = NULL, provider_operational_failure_kind = 'runtime'
            WHERE id = $1`,
            [sessionId],
          ),
        ).rejects.toMatchObject({ code: "23514" });
        await client.query("ROLLBACK TO SAVEPOINT missing_observation");
      });
    },
  );
});
