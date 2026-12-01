import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const SQL = await Bun.file("src/db/migrations/407-bridge-diagnosis-workspace-empty.sql").text();
const DOWN_SQL = await Bun.file("src/db/migrations/407-bridge-diagnosis-workspace-empty.down.sql").text();
const DB_REACHABLE = await isDbReachable();

/** The member migration 407 adds, and the member 219 already carries for "unknown". */
const RETIRED_REASON = "sandbox_workspace_empty";
const FALLBACK = "unclassified";
/** Migration 225 already opened this phase; 407 adds only a reason under it. */
const SHARED_PHASE = "sandbox_runtime_reached";

interface SeededSession {
  sessionId: string;
}

async function seedSession(client: PgClient): Promise<SeededSession> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'migration 407', $2)`, [
    teamId,
    `migration-407-${teamId}`,
  ]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `migration-407-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'migration 407', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  return { sessionId };
}

async function insertDiagnosis(
  client: PgClient,
  input: { sessionId: string; turnId: string; supportId: string; phase: string; reason: string },
): Promise<void> {
  await client.query(
    `INSERT INTO agent_turn_bridge_diagnoses (
       session_id, turn_id, support_id, diagnosis_version, primary_recorded_at,
       direction, phase, reason, selected_files, selected_bytes, failed_paths
     )
     VALUES ($1, $2, $3, 1, NOW(), 'pull', $4, $5, 0, 0, 0)`,
    [input.sessionId, input.turnId, input.supportId, input.phase, input.reason],
  );
}

interface DiagnosisRow {
  support_id: string;
  direction: string | null;
  phase: string | null;
  reason: string | null;
  selected_files: string | number | null;
  failed_paths: string | number | null;
}

async function readDiagnosis(client: PgClient, turnId: string): Promise<DiagnosisRow | undefined> {
  const { rows } = await client.query<DiagnosisRow>(
    `SELECT support_id, direction, phase, reason, selected_files, failed_paths
       FROM agent_turn_bridge_diagnoses WHERE turn_id = $1`,
    [turnId],
  );
  return rows[0];
}

describe("migration 407 — the empty-runtime diagnosis member", () => {
  test("the widening adds the reason and rewrites no existing row", () => {
    expect(SQL).toContain(`'${RETIRED_REASON}'`);
    // The phase list is untouched: 225 already opened `sandbox_runtime_reached`.
    expect(SQL).not.toContain("agent_turn_bridge_diagnoses_phase_check");
    expect(SQL).not.toMatch(/\b(UPDATE|DELETE)\b/i);
  });

  test("the rollback re-classifies the retired member instead of deleting the diagnosis", () => {
    // A diagnosis is the only durable record of a turn that may have lost a
    // designer's work once the worker log is gone. Narrowing the taxonomy
    // back must not take the support history with it.
    expect(DOWN_SQL).not.toMatch(/DELETE\s+FROM\s+agent_turn_bridge_diagnoses/i);
    expect(DOWN_SQL).toContain(`SET reason = '${FALLBACK}'`);
    expect(DOWN_SQL).toContain(`WHERE reason = '${RETIRED_REASON}'`);
  });

  test.skipIf(!DB_REACHABLE)(
    "rolling back keeps every diagnosis, degrades only the retired reason, and re-closes the enum",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { sessionId } = await seedSession(client);
        const emptyPullTurn = randomUUID();
        const untouchedTurn = randomUUID();
        await insertDiagnosis(client, {
          sessionId,
          turnId: emptyPullTurn,
          supportId: "00112233445566dd",
          phase: SHARED_PHASE,
          reason: RETIRED_REASON,
        });
        await insertDiagnosis(client, {
          sessionId,
          turnId: untouchedTurn,
          supportId: "00112233445566ee",
          phase: "host_context_apply",
          reason: "host_apply_failed",
        });

        await client.query(DOWN_SQL);

        const { rows: surviving } = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM agent_turn_bridge_diagnoses WHERE session_id = $1`,
          [sessionId],
        );
        expect(surviving[0]?.count).toBe("2");

        // The row that carried the retired reason keeps its support id, its
        // direction, and its phase (225 already owns that member); only the
        // reason degrades.
        expect(await readDiagnosis(client, emptyPullTurn)).toMatchObject({
          support_id: "00112233445566dd",
          direction: "pull",
          phase: SHARED_PHASE,
          reason: FALLBACK,
        });

        // A row that never used the retired reason is left exactly as written.
        expect(await readDiagnosis(client, untouchedTurn)).toMatchObject({
          phase: "host_context_apply",
          reason: "host_apply_failed",
        });

        // The narrowed constraint is back in force.
        await client.query("SAVEPOINT retired_reason_probe");
        let rejection: unknown;
        try {
          await insertDiagnosis(client, {
            sessionId,
            turnId: randomUUID(),
            supportId: "00112233445566ff",
            phase: SHARED_PHASE,
            reason: RETIRED_REASON,
          });
        } catch (error) {
          rejection = error;
        }
        expect(rejection).toMatchObject({ constraint: "agent_turn_bridge_diagnoses_reason_check" });
        await client.query("ROLLBACK TO SAVEPOINT retired_reason_probe");
      });
    },
  );
});
