import { describe, expect, test } from "bun:test";
import type pg from "pg";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  CLOUD_RUNNER_NAME,
  isRunnerRuntimeProvider,
  RUNNER_RUNTIME_PROVIDERS,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
} from "@/runtime/runtime-wire.ts";
import { MATERIALIZATION_RUNTIME_KINDS } from "../runtime-store.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("provider auth materialization runtime kinds", () => {
  test("the runtime-store closed set equals migration 494's CHECK", async () => {
    const pool = await getTestPool();
    const result = await pool.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conname = 'provider_auth_selections_materialization_runtime_kind_check'`,
    );
    expect(result.rows).toHaveLength(1);

    const admitted = [...(result.rows[0]?.definition.matchAll(/'([^']+)'::text/g) ?? [])]
      .map((match) => match[1])
      .filter((kind): kind is string => kind !== undefined)
      .sort();
    expect(admitted).toEqual([...MATERIALIZATION_RUNTIME_KINDS].sort());
    expect(MATERIALIZATION_RUNTIME_KINDS.filter(isRunnerRuntimeProvider)).toEqual([...RUNNER_RUNTIME_PROVIDERS]);
  });

  test(`the CHECK admits ${CLOUD_RUNNER_NAME} materializations and rejects an unknown runtime kind`, async () => {
    const pool = (await getTestPool()) as unknown as pg.Pool;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash)
         VALUES ('materialization-kind-' || gen_random_uuid() || '@test.local', 'h')
         RETURNING id`,
      );
      const userId = user.rows[0]?.id;
      if (!userId) throw new Error("materialization-kind user insert returned no row");
      const team = await client.query<{ id: string }>(
        `INSERT INTO teams (name, slug)
         VALUES ('materialization-kind', 'materialization-kind-' || gen_random_uuid())
         RETURNING id`,
      );
      const teamId = team.rows[0]?.id;
      if (!teamId) throw new Error("materialization-kind team insert returned no row");
      const task = await client.query<{ id: string }>(
        `INSERT INTO tasks (team_id, created_by, title)
         VALUES ($1, $2, 'materialization kind')
         RETURNING id`,
        [teamId, userId],
      );
      const taskId = task.rows[0]?.id;
      if (!taskId) throw new Error("materialization-kind task insert returned no row");
      const session = await client.query<{ id: string }>(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path)
         VALUES (gen_random_uuid(), $1, 'claude', '/tmp/materialization-kind')
         RETURNING id`,
        [taskId],
      );
      const sessionId = session.rows[0]?.id;
      if (!sessionId) throw new Error("materialization-kind session insert returned no row");

      const insertSelection = (runtimeKind: string) =>
        client.query(
          `INSERT INTO provider_auth_selections (
             agent_session_id, message_id, provider, auth_source, actor_user_id_snapshot,
             account_id_snapshot, account_label_snapshot, auth_epoch_snapshot, funding_source,
             materialization_generation, materialization_started_at, materialization_expires_at,
             materialization_runtime_kind
           ) VALUES (
             $1, gen_random_uuid(), 'claude', 'user_subscription', $2,
             gen_random_uuid(), 'Personal Claude', gen_random_uuid(), 'personal_subscription',
             gen_random_uuid(), NOW(), NOW() + INTERVAL '1 hour', $3
           )`,
          [sessionId, userId, runtimeKind],
        );

      await expect(insertSelection(RUNTIME_PROVIDER_CLOUD_RUNNER)).resolves.toBeDefined();
      await client.query("SAVEPOINT unknown_runtime_kind");
      try {
        await insertSelection("unknown-runtime");
        throw new Error("unknown materialization runtime kind was accepted");
      } catch (error) {
        expect(error).toMatchObject({
          constraint: "provider_auth_selections_materialization_runtime_kind_check",
        });
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT unknown_runtime_kind");
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
