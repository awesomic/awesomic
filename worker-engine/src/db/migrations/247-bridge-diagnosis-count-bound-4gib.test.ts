import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const SQL = await Bun.file("src/db/migrations/247-bridge-diagnosis-count-bound-4gib.sql").text();
const DOWN_SQL = await Bun.file("src/db/migrations/247-bridge-diagnosis-count-bound-4gib.down.sql").text();
const DB_REACHABLE = await isDbReachable();

const CONSTRAINT = "agent_turn_bridge_diagnoses_counts_bounded_check";
/** Ceiling migration 219 shipped, and the 4 GiB clamp migration 247 raises it to. */
const OLD_BOUND = 1000000000;
const NEW_BOUND = 4294967296;
/** Above the old ceiling, inside the new one — a byte counter for a 1 GiB+ transfer. */
const OVER_OLD_BOUND = 2000000000;

interface SeededSession {
  sessionId: string;
}

async function seedSession(client: PgClient): Promise<SeededSession> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'migration 247', $2)`, [
    teamId,
    `migration-247-${teamId}`,
  ]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `migration-247-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'migration 247', $2, $3)`, [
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
  input: { sessionId: string; turnId: string; supportId: string; selectedBytes: number },
): Promise<void> {
  await client.query(
    `INSERT INTO agent_turn_bridge_diagnoses (
       session_id, turn_id, support_id, diagnosis_version, primary_recorded_at,
       direction, phase, reason, selected_files, selected_bytes, failed_paths
     )
     VALUES ($1, $2, $3, 1, NOW(), 'pull', 'host_context_apply', 'host_apply_failed', 7, $4, 2)`,
    [input.sessionId, input.turnId, input.supportId, input.selectedBytes],
  );
}

async function readSelectedBytes(client: PgClient, turnId: string): Promise<number | undefined> {
  const { rows } = await client.query<{ selected_bytes: string | number | null }>(
    `SELECT selected_bytes FROM agent_turn_bridge_diagnoses WHERE turn_id = $1`,
    [turnId],
  );
  const value = rows[0]?.selected_bytes;
  return value == null ? undefined : Number(value);
}

describe("migration 247 — the raised bridge-diagnosis count bound", () => {
  test("the widening drops and re-adds the count constraint at the 4 GiB clamp", () => {
    expect(SQL).toContain(`DROP CONSTRAINT IF EXISTS ${CONSTRAINT}`);
    expect(SQL).toContain(`ADD CONSTRAINT ${CONSTRAINT}`);
    expect(SQL).toContain(`BETWEEN 0 AND ${NEW_BOUND}`);
    // Every member keeps its meaning; only the numeric ceiling moves.
    expect(SQL).not.toMatch(/\b(UPDATE|DELETE)\b/i);
  });

  test("the rollback restores the old 1,000,000,000 ceiling and clamps rather than deletes", () => {
    expect(DOWN_SQL).toContain(`DROP CONSTRAINT IF EXISTS ${CONSTRAINT}`);
    expect(DOWN_SQL).toContain(`ADD CONSTRAINT ${CONSTRAINT}`);
    expect(DOWN_SQL).toContain(`BETWEEN 0 AND ${OLD_BOUND}`);
    expect(DOWN_SQL).not.toMatch(/DELETE\s+FROM\s+agent_turn_bridge_diagnoses/i);
    expect(DOWN_SQL).toContain(`LEAST(selected_bytes, ${OLD_BOUND})`);
  });

  test.skipIf(!DB_REACHABLE)(
    "the raised bound accepts a 1 GiB+ counter and the rollback clamps it back and re-closes the constraint",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        const { sessionId } = await seedSession(client);

        // A counter above the old 1e9 ceiling but within the 4 GiB clamp is now
        // accepted — the diagnosis for a 1 GiB+ transfer can persist. This is the
        // real production fix.
        const bigTurn = randomUUID();
        await insertDiagnosis(client, {
          sessionId,
          turnId: bigTurn,
          supportId: "00112233445566aa",
          selectedBytes: OVER_OLD_BOUND,
        });
        expect(await readSelectedBytes(client, bigTurn)).toBe(OVER_OLD_BOUND);

        // Rolling back clamps the surviving row down to the old ceiling — the
        // diagnosis is kept, only its over-bound counter degrades.
        await client.query(DOWN_SQL);
        expect(await readSelectedBytes(client, bigTurn)).toBe(OLD_BOUND);

        // The narrowed constraint is back in force: a fresh over-bound counter
        // is rejected again.
        await client.query("SAVEPOINT over_bound_probe");
        let rejection: unknown;
        try {
          await insertDiagnosis(client, {
            sessionId,
            turnId: randomUUID(),
            supportId: "00112233445566bb",
            selectedBytes: OVER_OLD_BOUND,
          });
        } catch (error) {
          rejection = error;
        }
        expect(rejection).toMatchObject({ constraint: CONSTRAINT });
        await client.query("ROLLBACK TO SAVEPOINT over_bound_probe");
      });
    },
  );
});
