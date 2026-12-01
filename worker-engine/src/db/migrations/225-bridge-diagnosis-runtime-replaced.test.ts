import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const SQL = await Bun.file("src/db/migrations/225-bridge-diagnosis-runtime-replaced.sql").text();
const DOWN_SQL = await Bun.file("src/db/migrations/225-bridge-diagnosis-runtime-replaced.down.sql").text();
// Migration tests run against the current schema, where newer reason members
// exist. Narrowing 225's list is valid only after every later widening of the
// same constraint is rolled back, so apply those rollbacks first, newest first.
const LATER_REASON_ROLLBACKS_SQL = [
  await Bun.file("src/db/migrations/407-bridge-diagnosis-workspace-empty.down.sql").text(),
];
const DB_REACHABLE = await isDbReachable();

/** The members migration 225 adds, and the member 219 already carries for "unknown". */
const RETIRED_PHASE = "sandbox_runtime_reached";
const RETIRED_REASON = "sandbox_runtime_replaced";
const FALLBACK = "unclassified";

interface SeededSession {
  sessionId: string;
}

async function seedSession(client: PgClient): Promise<SeededSession> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'migration 225', $2)`, [
    teamId,
    `migration-225-${teamId}`,
  ]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `migration-225-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'migration 225', $2, $3)`, [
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
     VALUES ($1, $2, $3, 1, NOW(), 'pull', $4, $5, 7, 4096, 2)`,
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

describe("migration 225 — the runtime-replacement diagnosis members", () => {
  test("the widening adds both members and rewrites no existing row", () => {
    expect(SQL).toContain(`'${RETIRED_PHASE}'`);
    expect(SQL).toContain(`'${RETIRED_REASON}'`);
    // Existing members keep their meaning, so the widening touches no data and
    // the diagnosis version stays where it is.
    expect(SQL).not.toMatch(/\b(UPDATE|DELETE)\b/i);
  });

  test("the rollback re-classifies the retired members instead of deleting the diagnosis", () => {
    // A diagnosis is the only durable record of a turn that lost a designer's
    // work once the worker log is gone. Narrowing the taxonomy back must not
    // take the support history with it.
    expect(DOWN_SQL).not.toMatch(/DELETE\s+FROM\s+agent_turn_bridge_diagnoses/i);
    expect(DOWN_SQL).toContain(`WHEN phase = '${RETIRED_PHASE}' THEN '${FALLBACK}'`);
    expect(DOWN_SQL).toContain(`WHEN reason = '${RETIRED_REASON}' THEN '${FALLBACK}'`);
  });

  test.skipIf(!DB_REACHABLE)(
    "rolling back keeps every diagnosis, degrades only the retired members, and re-closes the enum",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { sessionId } = await seedSession(client);
        const replacedTurn = randomUUID();
        const untouchedTurn = randomUUID();
        await insertDiagnosis(client, {
          sessionId,
          turnId: replacedTurn,
          supportId: "00112233445566aa",
          phase: RETIRED_PHASE,
          reason: RETIRED_REASON,
        });
        await insertDiagnosis(client, {
          sessionId,
          turnId: untouchedTurn,
          supportId: "00112233445566bb",
          phase: "host_context_apply",
          reason: "host_apply_failed",
        });

        for (const later of LATER_REASON_ROLLBACKS_SQL) await client.query(later);
        await client.query(DOWN_SQL);

        const { rows: surviving } = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM agent_turn_bridge_diagnoses WHERE session_id = $1`,
          [sessionId],
        );
        expect(surviving[0]?.count).toBe("2");

        // The row that carried the retired members keeps its support id, its
        // direction, and its counts; only the classification degrades.
        expect(await readDiagnosis(client, replacedTurn)).toMatchObject({
          support_id: "00112233445566aa",
          direction: "pull",
          phase: FALLBACK,
          reason: FALLBACK,
        });
        const replaced = await readDiagnosis(client, replacedTurn);
        expect(Number(replaced?.selected_files)).toBe(7);
        expect(Number(replaced?.failed_paths)).toBe(2);

        // A row that never used a retired member is left exactly as written.
        expect(await readDiagnosis(client, untouchedTurn)).toMatchObject({
          phase: "host_context_apply",
          reason: "host_apply_failed",
        });

        // The narrowed constraints are back in force.
        await client.query("SAVEPOINT retired_member_probe");
        let rejection: unknown;
        try {
          await insertDiagnosis(client, {
            sessionId,
            turnId: randomUUID(),
            supportId: "00112233445566cc",
            phase: RETIRED_PHASE,
            reason: FALLBACK,
          });
        } catch (error) {
          rejection = error;
        }
        expect(rejection).toMatchObject({ constraint: "agent_turn_bridge_diagnoses_phase_check" });
        await client.query("ROLLBACK TO SAVEPOINT retired_member_probe");
      });
    },
  );
});
