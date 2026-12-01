/**
 * Why redelivery cannot recover the lost settlement mark by looking harder.
 *
 * `settlement-mark-ordering*.test.ts` answers the WRITE side: the mark cannot
 * move into the assistant reply's own INSERT, because a turn persists one row
 * per assistant text block and at any one block's INSERT the provider is still
 * working. The window it leaves open is small but real — a worker lost between
 * the last reply row and the mark leaves no settlement row, and redelivery
 * meets the replay fence.
 *
 * The obvious remaining move is to leave the write where it is and make the
 * READ smarter: at redelivery the provider is definitively not running, so ask
 * the database "is there a durable assistant reply for this turn and no
 * settlement row?" and, if so, resume settlement instead of refusing.
 *
 * These cases exist because that question cannot be answered. The two states it
 * must separate — the provider finished and the worker died before marking, and
 * the provider was mid-stream when the worker died — are not two states. They
 * are the same durable rows, produced by the same persistence path, and the
 * only thing that ever distinguished them was in the memory of a process that
 * no longer exists. The first case constructs both and pins that they are
 * byte-identical; the second shows what the read-side rule therefore does to
 * the turn it cannot see.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { RunAgentTurnInput, RunAgentTurnResult } from "@/agent/loop.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import type { WorkspaceBridgeResult } from "@/sandbox/file-bridge.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { executeAgentTurn } from "../agent-turn-execution.ts";
import { admitSandboxProviderRequest, sandboxProviderCheckoutGeneration } from "../sandbox-turn-provider-admission.ts";
import { resumeTurnSettlement } from "../settlement-recovery.ts";
import { claimTurnSettlementResume, loadTurnSettlement, markTurnSettlementPending } from "../turn-settlement-store.ts";

const DB_AVAILABLE = await isDbReachable();

const EMPTY_PULL: WorkspaceBridgeResult = {
  completion: "completed",
  count: 0,
  bytes: 0,
  deleted: 0,
  changedPaths: [],
  deletedPaths: [],
  skipped: {},
  failedPaths: [],
};

const EMPTY_SYNC: WorkspaceSyncResult = {
  projectId: null,
  synced: 0,
  syncedPaths: [],
  confirmedPaths: [],
  deletedPaths: [],
  deletedFolderPaths: [],
  createdFolderPaths: [],
  skipped: {},
};

interface SeededTurn {
  sessionId: string;
  taskId: string;
  turnId: string;
}

async function seedTurn(pool: PgPool): Promise<SeededTurn> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'read-side', $2)`, [teamId, `read-side-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `read-side-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'read-side', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'cursor', $3, 'running')`,
    [sessionId, taskId, `/tmp/${taskId}`],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Fix the header"}'::jsonb, NOW())`,
    [turnId, sessionId],
  );
  // Both turns reached the provider, so both carry the replay fence's own
  // evidence. Seeding it here keeps the comparison below honest: the fence
  // ledger is part of the durable state a read-side rule would consult.
  await sandboxProviderCheckoutGeneration(pool, { sessionId, turnId });
  await admitSandboxProviderRequest(pool, { sessionId, turnId, recoveryGeneration: 0, recoveryOwner: null });
  return { sessionId, taskId, turnId };
}

function block(sessionId: string, seq: number, text: string): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function toolUse(sessionId: string, seq: number): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "tool_use",
    content: { type: "tool_use", toolName: "Read", toolUseId: randomUUID(), input: { file_path: "/header.tsx" } },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

/**
 * One provider attempt, consumed by the real worker path, in which the worker
 * survives exactly `survivesBlocks` envelopes.
 *
 * Stopping delivery is a faithful model of worker loss rather than a shortcut:
 * `executeAgentTurn` awaits `appendMessage` before it pulls the next envelope,
 * so the generator only resumes once the previous row is durable. Refusing to
 * resume is precisely what a vanished process does — the remaining envelopes
 * are never requested, never persisted, and no failure is recorded anywhere,
 * because the code that would record one died with the worker.
 */
function providerAttempt(script: readonly AgentEventEnvelope[], survivesBlocks: number): RunAgentTurnResult {
  async function* events(): AsyncGenerator<AgentEventEnvelope, void, void> {
    for (const [index, envelope] of script.entries()) {
      if (index >= survivesBlocks) return;
      yield envelope;
    }
  }
  return {
    events: events(),
    done: Promise.resolve({
      providerSessionId: null,
      sdkSessionId: null,
      error: null,
      usage: null,
      budgetPaused: false,
      settlement: {} as never,
      touchedFiles: [],
      turnContextTokens: null,
    }),
  };
}

/** Run one attempt through the worker's real envelope-persistence path. */
async function runAttempt(
  pool: PgPool,
  turn: SeededTurn,
  script: readonly AgentEventEnvelope[],
  survivesBlocks: number,
): Promise<void> {
  const store = createAgentSessionStore(pool);
  await executeAgentTurn({
    sessionId: turn.sessionId,
    provider: "cursor",
    initialSdkSessionId: null,
    staleProviderSessionId: null,
    buildTurnInput: () => ({}) as RunAgentTurnInput,
    store,
    bus: { publish: () => {} },
    providerAuthSelection: null,
    log: { warn: () => {} },
    observeEvent: () => {},
    onVideoFailure: () => {},
    onMediaUsage: () => {},
    onConnectorCall: () => {},
    onGeneratedVideo: () => {},
    run: () => providerAttempt(script, survivesBlocks),
    signal: AbortSignal.timeout(30_000),
  });
}

interface DurableTurnFootprint {
  messages: Array<{ seq: number; role: string; message_type: string; text: string | null; subagent_id: string | null }>;
  settlement: unknown;
  admission: { admitted: boolean; claimed: boolean } | null;
  sessionStatus: string;
  bridgeDiagnoses: number;
}

/**
 * Everything durable a redelivery could consult about this turn, with identity
 * and timing projected out. Ids and timestamps differ between any two turns and
 * carry no information about whether the provider finished, so leaving them in
 * would make the comparison pass vacuously.
 */
async function durableFootprint(pool: PgPool, turn: SeededTurn): Promise<DurableTurnFootprint> {
  const messages = await pool.query<{
    seq: number;
    role: string;
    message_type: string;
    text: string | null;
    subagent_id: string | null;
  }>(
    `SELECT seq, role, message_type, content->>'text' AS text, subagent_id::text AS subagent_id
       FROM agent_messages
      WHERE session_id = $1
      ORDER BY seq`,
    [turn.sessionId],
  );
  const admission = await pool.query<{ admitted: boolean; claimed: boolean }>(
    `SELECT admitted_at IS NOT NULL AS admitted, recovery_claimed_at IS NOT NULL AS claimed
       FROM sandbox_turn_admissions
      WHERE session_id = $1 AND turn_id = $2`,
    [turn.sessionId, turn.turnId],
  );
  const session = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [
    turn.sessionId,
  ]);
  const diagnoses = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM agent_turn_bridge_diagnoses WHERE session_id = $1`,
    [turn.sessionId],
  );
  return {
    messages: messages.rows.map((row) => ({ ...row, seq: Number(row.seq) })),
    settlement: await loadTurnSettlement(pool, turn),
    admission: admission.rows[0] ?? null,
    sessionStatus: session.rows[0]?.status ?? "missing",
    bridgeDiagnoses: Number(diagnoses.rows[0]?.count ?? "0"),
  };
}

describe.skipIf(!DB_AVAILABLE)("settlement read-side detection", () => {
  test("a finished provider and a worker lost mid-stream leave the same durable turn", async () => {
    const pool = await getTestPool();

    // The provider finished. Its one text block is the answer, and the clean
    // terminal event persists nothing at all — `session.completed` maps to zero
    // envelopes (`agent/loop.ts` `terminalEventToEnvelopes`), so a turn that
    // ends well writes no terminator. The worker then died before the mark.
    const finished = await seedTurn(pool);
    await runAttempt(pool, finished, [block(finished.sessionId, 2, "Fixed the header.")], 1);

    // The provider was mid-stream: the same opening text, then a tool call and
    // the real answer still to come. The worker died after the first block.
    const lost = await seedTurn(pool);
    await runAttempt(
      pool,
      lost,
      [
        block(lost.sessionId, 2, "Fixed the header."),
        toolUse(lost.sessionId, 3),
        block(lost.sessionId, 4, "The header still overlaps on mobile — reverting."),
      ],
      1,
    );

    // Identical. Not merely similar: the same rows, in the same order, with the
    // same fence evidence and the same session status. A redelivery reading the
    // database sees one state, and the question "did the provider finish?" has
    // no answer in it.
    //
    // If a future change gives a completed turn a durable terminator, this
    // assertion is what fails, and closing the window becomes possible on
    // purpose rather than by accident.
    expect(await durableFootprint(pool, lost)).toEqual(await durableFootprint(pool, finished));
  });

  test("so resuming settlement on a durable reply settles a turn the provider never finished", async () => {
    const pool = await getTestPool();
    const lost = await seedTurn(pool);
    await runAttempt(
      pool,
      lost,
      [
        block(lost.sessionId, 2, "Let me look at that file."),
        toolUse(lost.sessionId, 3),
        block(lost.sessionId, 4, "Fixed it — the header no longer overlaps."),
      ],
      1,
    );

    // The candidate rule, applied at redelivery exactly as proposed: a durable
    // assistant reply exists, no settlement row exists, so settlement is owed.
    // Every clause is satisfied, and the turn it is satisfied by is truncated.
    expect(await loadTurnSettlement(pool, lost)).toBeNull();
    expect(await markTurnSettlementPending(pool, lost)).toBe(true);
    expect((await claimTurnSettlementResume(pool, lost)).claim).toBe("resume_settlement");

    const result = await resumeTurnSettlement({
      pool,
      sessionId: lost.sessionId,
      turnId: lost.turnId,
      taskId: lost.taskId,
      workspaceDir: "/tmp/settlement-read-side",
      chatContextRoot: null,
      snapshotId: null,
      signal: AbortSignal.timeout(30_000),
      acquire: async () => ({ sandbox: {} as never, sandboxName: "settlement-read-side-test" }),
      pull: async () => EMPTY_PULL,
      settleWorkspace: async () => EMPTY_SYNC,
      release: (async () => {}) as never,
    });

    // A successful, terminal turn whose entire visible answer is the agent
    // announcing it is about to read a file. The provider is never asked to
    // finish, because a resume claim carries no authority to ask it. The replay
    // fence's refusal — the behaviour this rule would replace — is worse for
    // the user only in that it says so out loud.
    expect(result.outcome).toBe("settled");
    expect((await loadTurnSettlement(pool, lost))?.state).toBe("settled");
    const { rows } = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [
      lost.sessionId,
    ]);
    expect(rows[0]?.status).toBe("idle");
    const visible = await pool.query<{ text: string }>(
      `SELECT content->>'text' AS text
         FROM agent_messages
        WHERE session_id = $1 AND role = 'assistant' AND message_type = 'message'
        ORDER BY seq`,
      [lost.sessionId],
    );
    expect(visible.rows.map((row) => row.text)).toEqual(["Let me look at that file."]);
  });
});
