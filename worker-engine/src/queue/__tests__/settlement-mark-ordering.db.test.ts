/**
 * When the settlement mark may be written — and what breaks if it is written
 * any earlier.
 *
 * `agent_turn_settlements` says one thing: "this turn's provider work is over;
 * a redelivery owes settlement and nothing else." `agent-worker.ts` therefore
 * writes the mark at the one instant that sentence becomes true — after the
 * provider stream has ended AND after the durable retry decision has refused
 * another provider attempt.
 *
 * The obvious way to make the mark unloseable is to write it inside the INSERT
 * that persists the assistant reply, so "reply durable" and "mark written" are
 * one atomic fact. These cases exist because that shape is not available here.
 * A turn does not persist "the assistant reply"; it persists one row per
 * assistant text block, and a tool-using turn emits several — the opening
 * "Let me look at that file." is a durable assistant reply by every test the
 * INSERT could apply. At that row's INSERT the provider is still streaming, so
 * the mark would assert a sentence that is not yet true, and the two cases
 * below are what a redelivery then does with it.
 *
 * The first case pins the window that is genuinely still open, so it is not
 * mistaken for a closed one.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resumeTurnSettlement } from "../settlement-recovery.ts";
import { claimTurnSettlementResume, loadTurnSettlement, markTurnSettlementPending } from "../turn-settlement-store.ts";

const DB_AVAILABLE = await isDbReachable();

interface SeededTurn {
  sessionId: string;
  turnId: string;
  taskId: string;
}

/** A session with one user turn and no assistant rows yet. */
async function seedTurn(pool: PgPool): Promise<SeededTurn> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'mark-order', $2)`, [
    teamId,
    `mark-order-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `mark-order-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'mark-order', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Fix the header"}'::jsonb, NOW())`,
    [turnId, sessionId],
  );
  return { sessionId, turnId, taskId };
}

/** Persist one assistant text block of the turn, as the stream loop would. */
async function appendAssistantBlock(pool: PgPool, turn: SeededTurn, seq: number, text: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, $3, 'assistant', 'message', $4::jsonb, NOW())`,
    [id, turn.sessionId, seq, JSON.stringify({ type: "message", role: "assistant", text })],
  );
  return id;
}

const NOOP_SANDBOX = { sandbox: {} as never, sandboxName: "settlement-mark-ordering-test" };

/** Settle a claimed turn without a sandbox, provider, or real bridge. */
async function runRecovery(pool: PgPool, turn: SeededTurn): Promise<string> {
  const result = await resumeTurnSettlement({
    pool,
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    taskId: turn.taskId,
    workspaceDir: "/tmp/settlement-mark-ordering",
    chatContextRoot: null,
    snapshotId: null,
    signal: AbortSignal.timeout(30_000),
    acquire: async () => NOOP_SANDBOX,
    pull: (async () => ({
      count: 0,
      bytes: 0,
      deleted: 0,
      skipped: {},
      completion: "completed",
      changedPaths: [],
      deletedPaths: [],
      failedPaths: [],
    })) as never,
    settleWorkspace: async () => ({
      projectId: null,
      synced: 0,
      syncedPaths: [],
      confirmedPaths: [],
      deletedPaths: [],
      deletedFolderPaths: [],
      createdFolderPaths: [],
      skipped: {},
    }),
    release: (async () => {}) as never,
  });
  return result.outcome;
}

describe.skipIf(!DB_AVAILABLE)("settlement mark ordering", () => {
  test("a reply whose mark died with the worker still meets the replay fence", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await appendAssistantBlock(pool, turn, 2, "Fixed the header.");

    // The worker died between persisting the reply and writing the mark. This
    // window is open by design, not by oversight: nothing durable distinguishes
    // it from a turn whose provider never finished, so redelivery is refused by
    // the replay fence rather than resumed. Recorded here so the boundary is
    // explicit and a future closure has to change this expectation on purpose.
    expect(await loadTurnSettlement(pool, turn)).toBeNull();
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({ claim: "not_settling" });
  });

  test("a mark written at the turn's first reply abandons the rest of the provider's work", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    // The turn's opening text block, persisted while the provider is still
    // working. A mark written inside this row's own INSERT binds here, because
    // no later block exists yet to bind to.
    await appendAssistantBlock(pool, turn, 2, "Let me look at that file.");
    expect(await markTurnSettlementPending(pool, turn)).toBe(true);

    // The worker dies here — before the tool calls, before the real answer.
    // Redelivery reads the mark as "provider work is over".
    expect((await claimTurnSettlementResume(pool, turn)).claim).toBe("resume_settlement");
    expect(await runRecovery(pool, turn)).toBe("settled");

    // The turn is now terminal and successful, and the only thing the user was
    // ever told is that the agent was about to look at a file. The provider is
    // never asked to finish, because a resume claim carries no authority to ask
    // it. That is a worse outcome than the refusal above, which at least leaves
    // a recorded cause and a turn the user can run again.
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settled");
    const { rows } = await pool.query<{ text: string }>(
      `SELECT content->>'text' AS text
         FROM agent_messages
        WHERE session_id = $1 AND role = 'assistant' AND message_type = 'message'
        ORDER BY seq`,
      [turn.sessionId],
    );
    expect(rows.map((row) => row.text)).toEqual(["Let me look at that file."]);
  });

  test("a mark that precedes the retry decision forecloses the retry permanently", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await appendAssistantBlock(pool, turn, 2, "Starting on it.");
    // A mark carried by the reply's INSERT is already durable when the provider
    // then fails in a way the durable retry evidence would admit another attempt
    // for. That retry is delivered as the same queue job, and the settlement
    // claim is read before any provider admission — so the attempt is consumed
    // as a settlement resume instead.
    await markTurnSettlementPending(pool, turn);
    expect((await claimTurnSettlementResume(pool, turn)).claim).toBe("resume_settlement");
    expect(await runRecovery(pool, turn)).toBe("settled");

    // Not merely skipped once: settlement states are terminal, so every later
    // delivery of this turn acks against a settled row. The admitted retry can
    // never run.
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({ claim: "already_terminal", state: "settled" });
  });
});
