import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { type AgentSessionRow, archiveProviderSession } from "@/agent/session.ts";
import { finalizeSessionAndTask } from "@/agent/session-finalize.ts";
import { buildTurnSettlementPublicReceipt, parseTurnSettlementPublicReceipt } from "@/agent/turn-settlement-notice.ts";
import {
  buildWorkspaceSettlementReceipt,
  parseWorkspaceSettlementReceipt,
} from "@/agent/workspace-settlement-receipt.ts";
import {
  claimTurnSettlementResume,
  finishTurnSettlement,
  InvalidTurnSettlementRowError,
  loadTurnSettlement,
  MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS,
  markTurnSettlementPending,
  saveTurnSettlementReceipt,
} from "../turn-settlement-store.ts";

const DB_AVAILABLE = await isDbReachable();

interface SeededTurn {
  sessionId: string;
  turnId: string;
  replyMessageId: string;
  taskId: string;
}

async function seedTurn(pool: PgPool): Promise<SeededTurn> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const replyMessageId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'settlement', $2)`, [
    teamId,
    `settlement-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `settlement-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'settlement', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  // The mark resolves the reply itself, so a turn only settles when it really
  // produced one. Both rows are required for these cases to mean anything.
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Test"}'::jsonb, NOW())`,
    [turnId, sessionId],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 2, 'assistant', 'message', '{"type":"message","role":"assistant","text":"ok"}'::jsonb, NOW())`,
    [replyMessageId, sessionId],
  );
  return { sessionId, turnId, replyMessageId, taskId };
}

async function pendingSettlementCount(pool: PgPool, sessionId: string): Promise<number> {
  const result = await pool.query<{ pending: string }>(
    `SELECT COUNT(*)::text AS pending
       FROM agent_turn_settlements
      WHERE session_id = $1 AND state = 'settlement_pending'`,
    [sessionId],
  );
  return Number(result.rows[0]?.pending ?? "0");
}

async function markPending(pool: PgPool, input: { sessionId: string; turnId: string }): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await markTurnSettlementPending(client, input);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
}

const completeReceipt = buildWorkspaceSettlementReceipt({
  pull: {
    status: "completed",
    manifestComplete: true,
    truncation: null,
    changedPaths: ["index.html"],
    deletedPaths: [],
    skipped: [],
  },
  projectFiles: {
    status: "completed",
    mode: "successful",
    manifest: [],
    syncedPaths: ["index.html"],
    updatedPaths: ["index.html"],
    deletedPaths: [],
    skipped: [],
  },
  publications: { status: "completed", artifacts: [], failures: [] },
});

async function saveCompleteReceipt(pool: PgPool, turn: { sessionId: string; turnId: string }): Promise<void> {
  expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: completeReceipt })).toEqual(completeReceipt);
}

describe.skipIf(!DB_AVAILABLE)("turn settlement store", () => {
  test("a turn that never reached settlement is not claimable, and stays on the ordinary path", async () => {
    const pool = await getTestPool();
    const { sessionId, turnId } = await seedTurn(pool);
    expect(await loadTurnSettlement(pool, { sessionId, turnId })).toBeNull();
    expect(await claimTurnSettlementResume(pool, { sessionId, turnId })).toEqual({ claim: "not_settling" });
  });

  test("the pending mark is written transactionally with the reply and survives redelivery", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);

    const stored = await loadTurnSettlement(pool, turn);
    expect(stored).toEqual({
      state: "settlement_pending",
      replyMessageId: turn.replyMessageId,
      resumeAttempts: 0,
    });

    const claim = await claimTurnSettlementResume(pool, turn);
    expect(claim).toEqual({
      claim: "resume_settlement",
      replyMessageId: turn.replyMessageId,
      resumeAttempts: 1,
    });
  });

  test("a sub-agent's answer posted after the root's reply is never bound as the turn's reply", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 3, 'assistant', 'message',
               '{"type":"message","role":"assistant","text":"child","runAgentReply":{"occurrenceId":"o","provider":"codex"}}'::jsonb,
               NOW())`,
      [randomUUID(), turn.sessionId],
    );
    await markPending(pool, turn);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(turn.replyMessageId);
  });

  test("a rolled-back reply transaction leaves no settlement owed", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await markTurnSettlementPending(client, turn);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    // The reply and the settlement mark share a transaction precisely so this
    // pair cannot disagree.
    expect(await loadTurnSettlement(pool, turn)).toBeNull();
  });

  test("marking twice keeps the first reply binding rather than rebinding the turn", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    // A later assistant message must not steal the binding from the reply the
    // turn already settled against.
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 3, 'assistant', 'message', '{"type":"message","role":"assistant","text":"later"}'::jsonb, NOW())`,
      [randomUUID(), turn.sessionId],
    );
    await markPending(pool, turn);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(turn.replyMessageId);
  });

  test("a settled turn is terminal and a later redelivery has nothing to resume", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await saveCompleteReceipt(pool, turn);
    expect(await finishTurnSettlement(pool, { ...turn, state: "settled" })).toEqual({
      outcome: "transitioned",
      state: "settled",
    });
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({ claim: "already_terminal", state: "settled" });
    // Terminal never reopens.
    expect(await finishTurnSettlement(pool, { ...turn, state: "settlement_failed" })).toEqual({
      outcome: "already_terminal",
      state: "settled",
    });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settled");
  });

  test("finishing a missing settlement reports that no durable row exists", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    expect(await finishTurnSettlement(pool, { ...turn, state: "settled" })).toEqual({ outcome: "missing" });
  });

  test("a locked pending settlement reports contention without claiming terminal truth", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await saveCompleteReceipt(pool, turn);
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query(`SELECT 1 FROM agent_turn_settlements WHERE session_id = $1 AND turn_id = $2 FOR UPDATE`, [
        turn.sessionId,
        turn.turnId,
      ]);

      expect(await finishTurnSettlement(pool, { ...turn, state: "settled" })).toEqual({
        outcome: "still_pending",
      });
      expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_pending");
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
  });

  test("concurrent finishers produce one terminal transition and one retry-safe proof", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await saveCompleteReceipt(pool, turn);
    const results = await Promise.all([
      finishTurnSettlement(pool, { ...turn, state: "settled" }),
      finishTurnSettlement(pool, { ...turn, state: "settled" }),
    ]);

    expect(results.filter((result) => result.outcome === "transitioned")).toHaveLength(1);
    expect(results.every((result) => result.outcome !== "missing")).toBe(true);
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settled");
  });

  // ARCHIVAL — every case below archives the session the way production does
  // and asserts the settlement follows. The version of this test that shipped
  // with migration 221 called `finishTurnSettlement(..., 'archived')` directly,
  // so it was green while no production path could reach the state at all
  // (#1874). Driving the real archival writers is the whole point: these fail
  // without migration 224's trigger.

  test("the runaway guard's archive terminates the turn, not perpetually pending", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);

    // The path `queue/runaway-guard-evidence.ts:settleRunawayCap` takes: the store's
    // `finalizeWithTask` is this function.
    await finalizeSessionAndTask(pool, { sessionId: turn.sessionId, taskId: turn.taskId, status: "archived" });

    expect((await loadTurnSettlement(pool, turn))?.state).toBe("archived");
    expect(await pendingSettlementCount(pool, turn.sessionId)).toBe(0);
    // A redelivery of the same turn now has nothing to resume — which is also
    // what stops it provisioning a settlement sandbox for a dead session.
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({ claim: "already_terminal", state: "archived" });
  });

  test("archiving on provider replacement leaves no settlement owed", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);

    // `agent/session.ts:archiveProviderSession` — reached from provider change,
    // the session failure limit, and session retry. It writes inside the
    // caller's transaction, so the settlement must move inside it too.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await archiveProviderSession(client, { id: turn.sessionId, compact_requested_at: null } as AgentSessionRow);
      // Still uncommitted: the settlement is already archived in this snapshot.
      const inTx = await client.query<{ state: string }>(
        `SELECT state FROM agent_turn_settlements WHERE session_id = $1 AND turn_id = $2`,
        [turn.sessionId, turn.turnId],
      );
      expect(inTx.rows[0]?.state).toBe("archived");
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    expect((await loadTurnSettlement(pool, turn))?.state).toBe("archived");
    expect(await pendingSettlementCount(pool, turn.sessionId)).toBe(0);
  });

  test("a bulk archive across a project strands nothing either", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);

    // Project workspace rollout archives every session of a project in ONE
    // statement that also rewrites `cwd_path`
    // (`workspace-rollout/workspace-project-rollout-state.ts`). Written as raw
    // SQL on purpose: the guarantee is meant to belong to the table rather than
    // to a list of callers, so an archival writer this test does not import
    // must still leave nothing pending.
    await pool.query(
      `UPDATE agent_sessions s
          SET status = 'archived', cwd_path = $2, updated_at = NOW()
         FROM tasks t
        WHERE s.task_id = t.id
          AND s.id = $1`,
      [turn.sessionId, "/tmp/canonical-project"],
    );

    expect((await loadTurnSettlement(pool, turn))?.state).toBe("archived");
    expect(await pendingSettlementCount(pool, turn.sessionId)).toBe(0);
  });

  test("archival never rewrites a turn that already finished its own settlement", async () => {
    const pool = await getTestPool();
    const settledTurn = await seedTurn(pool);
    await markPending(pool, settledTurn);
    await finishTurnSettlement(pool, { ...settledTurn, state: "settlement_failed" });

    await finalizeSessionAndTask(pool, {
      sessionId: settledTurn.sessionId,
      taskId: settledTurn.taskId,
      status: "archived",
    });

    // A failed save is the reason the transcript marks that reply. Archiving the
    // session must not erase it into a state the notice ignores.
    expect((await loadTurnSettlement(pool, settledTurn))?.state).toBe("settlement_failed");
  });

  test("re-archiving an already-archived session does not disturb its settlements", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await finalizeSessionAndTask(pool, { sessionId: turn.sessionId, taskId: turn.taskId, status: "archived" });
    const first = await pool.query<{ updated_at: Date }>(
      `SELECT updated_at FROM agent_turn_settlements WHERE session_id = $1 AND turn_id = $2`,
      [turn.sessionId, turn.turnId],
    );

    // A duplicate or late archive is ordinary (`finalizeSessionAndTask` guards
    // for exactly that). It must be a no-op here rather than a second write.
    await finalizeSessionAndTask(pool, { sessionId: turn.sessionId, taskId: turn.taskId, status: "archived" });

    const second = await pool.query<{ updated_at: Date }>(
      `SELECT updated_at FROM agent_turn_settlements WHERE session_id = $1 AND turn_id = $2`,
      [turn.sessionId, turn.turnId],
    );
    expect(second.rows[0]?.updated_at).toEqual(first.rows[0]?.updated_at as Date);
  });

  test("the row claim gives concurrent redeliveries distinct generations; the task runtime lock owns serialization", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    const [first, second] = await Promise.all([
      claimTurnSettlementResume(pool, turn),
      claimTurnSettlementResume(pool, turn),
    ]);
    const attempts = [first, second]
      .filter(
        (claim): claim is Extract<typeof first, { claim: "resume_settlement" }> => claim.claim === "resume_settlement",
      )
      .map((claim) => claim.resumeAttempts)
      .sort();
    // Both may claim at this store layer; the worker-level task advisory lock
    // serializes execution. This CAS only guarantees distinct generations.
    expect(attempts).toEqual([1, 2]);
  });

  test("the resume budget is bounded so redelivery cannot loop forever", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await pool.query(`UPDATE agent_turn_settlements SET resume_attempts = $3 WHERE session_id = $1 AND turn_id = $2`, [
      turn.sessionId,
      turn.turnId,
      MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS,
    ]);
    expect(await claimTurnSettlementResume(pool, turn)).toEqual({ claim: "attempts_exhausted" });
  });

  test("a completed pull still spends the resume budget, so retirement retries end", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await saveCompleteReceipt(pool, turn);
    await pool.query(`UPDATE agent_turn_settlements SET resume_attempts = $3 WHERE session_id = $1 AND turn_id = $2`, [
      turn.sessionId,
      turn.turnId,
      MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS,
    ]);

    expect(await claimTurnSettlementResume(pool, turn)).toEqual({
      claim: "attempts_exhausted",
      receipt: completeReceipt,
    });
  });

  test("two equal-text turns of one session settle independently", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const second = { sessionId: turn.sessionId, turnId: randomUUID() };
    const secondReplyMessageId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 3, 'user', 'message', '{"type":"message","role":"user","text":"Test"}'::jsonb, NOW())`,
      [second.turnId, turn.sessionId],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 4, 'assistant', 'message', '{"type":"message","role":"assistant","text":"ok"}'::jsonb, NOW())`,
      [secondReplyMessageId, turn.sessionId],
    );
    // The later turn has already replied by the time the older turn's mark
    // runs — the exact redelivery shape this table exists for. Each turn must
    // bind the nearest reply AFTER itself, not the session's newest reply.
    // Binding the newest would point both settlements at one message, and
    // nothing downstream catches it: there is no uniqueness on
    // `reply_message_id`, and the transcript join takes whichever row it finds.
    await markPending(pool, turn);
    await markPending(pool, second);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(turn.replyMessageId);
    expect((await loadTurnSettlement(pool, second))?.replyMessageId).toBe(secondReplyMessageId);
    await saveCompleteReceipt(pool, turn);
    await finishTurnSettlement(pool, { ...turn, state: "settled" });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settled");
    expect((await loadTurnSettlement(pool, second))?.state).toBe("settlement_pending");
  });

  test("settled remains pending until a semantically complete receipt is durable", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);

    expect(await finishTurnSettlement(pool, { ...turn, state: "settled" })).toEqual({ outcome: "still_pending" });
    expect((await loadTurnSettlement(pool, turn))?.state).toBe("settlement_pending");

    await saveCompleteReceipt(pool, turn);
    expect(await finishTurnSettlement(pool, { ...turn, state: "settled" })).toEqual({
      outcome: "transitioned",
      state: "settled",
    });
    expect((await loadTurnSettlement(pool, turn))?.receipt).toEqual(completeReceipt);
  });

  test("receipt progress is monotonic and is returned to settlement-only recovery", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    const projectFilesSettled = buildWorkspaceSettlementReceipt({
      ...completeReceipt,
      publications: { status: "pending", artifacts: [], failures: [] },
    });
    const pulled = buildWorkspaceSettlementReceipt({
      ...completeReceipt,
      projectFiles: {
        status: "pending",
        mode: "successful",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "pending", artifacts: [], failures: [] },
    });
    const richerPulled = buildWorkspaceSettlementReceipt({
      ...pulled,
      pull: {
        ...pulled.pull,
        changedPaths: ["index.html", "site/app.css"],
      },
    });
    const settledWithRicherPull = buildWorkspaceSettlementReceipt({
      ...projectFilesSettled,
      pull: {
        ...projectFilesSettled.pull,
        changedPaths: ["index.html", "site/app.css"],
      },
    });

    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: pulled })).toEqual(pulled);
    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: richerPulled })).toEqual(richerPulled);
    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: projectFilesSettled })).toEqual(
      settledWithRicherPull,
    );
    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: pulled })).toEqual(settledWithRicherPull);
    expect(await claimTurnSettlementResume(pool, turn)).toMatchObject({
      claim: "resume_settlement",
      receipt: settledWithRicherPull,
    });
  });

  test("persists compact v2 JSONB while returning the exact recovery receipt", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);

    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: completeReceipt })).toEqual(completeReceipt);
    const raw = await pool.query<{
      receipt: { version: number; paths: string[] };
      public_receipt: unknown;
    }>(`SELECT receipt, public_receipt FROM agent_turn_settlements WHERE session_id = $1 AND turn_id = $2`, [
      turn.sessionId,
      turn.turnId,
    ]);
    expect(raw.rows[0]?.receipt.version).toBe(2);
    expect(raw.rows[0]?.receipt.paths).toEqual(["index.html"]);
    expect(parseTurnSettlementPublicReceipt(raw.rows[0]?.public_receipt)).toEqual(
      buildTurnSettlementPublicReceipt(completeReceipt),
    );
    expect((await loadTurnSettlement(pool, turn))?.receipt).toEqual(completeReceipt);
  });

  test("a transaction rollback preserves atomic absence of durable and public receipts", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await expect(saveTurnSettlementReceipt(client, { ...turn, receipt: completeReceipt })).resolves.toEqual(
        completeReceipt,
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const raw = await pool.query<{ receipt: unknown; public_receipt: unknown }>(
      `SELECT receipt, public_receipt
         FROM agent_turn_settlements
        WHERE session_id = $1 AND turn_id = $2`,
      [turn.sessionId, turn.turnId],
    );
    expect(raw.rows[0]).toEqual({ receipt: null, public_receipt: null });
  });

  test("concurrent same-stage receipt writers merge facts instead of losing the first winner", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    const pulledFor = (path: string) =>
      buildWorkspaceSettlementReceipt({
        pull: {
          status: "completed",
          manifestComplete: true,
          truncation: null,
          changedPaths: [path],
          deletedPaths: [],
          skipped: [],
        },
        projectFiles: {
          status: "pending",
          mode: "successful",
          manifest: [{ path, deleted: false, kind: "file" }],
          syncedPaths: [],
          updatedPaths: [],
          deletedPaths: [],
          skipped: [],
        },
        publications: { status: "pending", artifacts: [], failures: [] },
      });

    await Promise.all([
      saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledFor("a.txt") }),
      saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledFor("b.txt") }),
    ]);

    expect((await loadTurnSettlement(pool, turn))?.receipt).toMatchObject({
      pull: { changedPaths: ["a.txt", "b.txt"] },
      projectFiles: {
        manifest: [
          { path: "a.txt", deleted: false, kind: "file" },
          { path: "b.txt", deleted: false, kind: "file" },
        ],
      },
    });
  });

  test("concurrent partial same-reason skips persist parseable unknown loss", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    const pulledFor = (path: string) =>
      buildWorkspaceSettlementReceipt({
        pull: {
          status: "incomplete",
          manifestComplete: true,
          truncation: null,
          changedPaths: [],
          deletedPaths: [],
          skipped: [{ reason: "transfer_failed", count: 2, paths: [path] }],
        },
        projectFiles: {
          status: "completed",
          mode: "successful",
          manifest: [],
          syncedPaths: [],
          updatedPaths: [],
          deletedPaths: [],
          skipped: [],
        },
        publications: { status: "completed", artifacts: [], failures: [] },
      });

    await Promise.all([
      saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledFor("known-a.mov") }),
      saveTurnSettlementReceipt(pool, { ...turn, receipt: pulledFor("known-b.mov") }),
    ]);

    const raw = await pool.query<{ receipt: unknown; public_receipt: unknown }>(
      `SELECT receipt, public_receipt
         FROM agent_turn_settlements
        WHERE session_id = $1 AND turn_id = $2`,
      [turn.sessionId, turn.turnId],
    );
    const persisted = parseWorkspaceSettlementReceipt(raw.rows[0]?.receipt);
    if (!persisted) throw new Error("concurrent receipt row was not parseable");
    expect(persisted).toMatchObject({
      pull: {
        skipped: [
          {
            reason: "transfer_failed",
            count: 2,
            countExact: false,
            paths: ["known-a.mov", "known-b.mov"],
          },
        ],
      },
      loss: { certainty: "unknown", knownPaths: ["known-a.mov", "known-b.mov"] },
    });
    expect(parseTurnSettlementPublicReceipt(raw.rows[0]?.public_receipt)).toEqual(
      buildTurnSettlementPublicReceipt(persisted),
    );
    expect((await loadTurnSettlement(pool, turn))?.receipt).toEqual(persisted);
  });

  test("a failed receipt can reach final safe-write truth, which an earlier failed snapshot cannot regress", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    const failed = buildWorkspaceSettlementReceipt({
      pull: {
        status: "failed",
        manifestComplete: false,
        truncation: null,
        changedPaths: [],
        deletedPaths: [],
        skipped: [{ reason: "transfer_failed", count: 1, paths: [] }],
      },
      projectFiles: {
        status: "pending",
        mode: "failed",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "pending", artifacts: [], failures: [] },
    });

    const restartedPull = buildWorkspaceSettlementReceipt({
      ...completeReceipt,
      projectFiles: {
        status: "pending",
        mode: "failed",
        manifest: [],
        syncedPaths: [],
        updatedPaths: [],
        deletedPaths: [],
        skipped: [],
      },
      publications: { status: "pending", artifacts: [], failures: [] },
    });
    const repaired = buildWorkspaceSettlementReceipt({
      ...completeReceipt,
      projectFiles: {
        ...completeReceipt.projectFiles,
        mode: "failed",
      },
      publications: { status: "withheld", artifacts: [], failures: [] },
    });

    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: failed })).toEqual(failed);
    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: restartedPull })).toEqual(restartedPull);
    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: repaired })).toEqual(repaired);
    expect(await saveTurnSettlementReceipt(pool, { ...turn, receipt: failed })).toEqual(repaired);
  });

  test("the rolling-safe DB shape rejects a structurally corrupt receipt", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    // The private receipt column deliberately carries no SQL shape CHECK: the
    // TypeScript codec is the single validating owner on write and read, so a
    // raw corrupt write lands in storage and the read side fails closed
    // instead of ever surfacing it as a receipt.
    await pool.query(
      `UPDATE agent_turn_settlements
          SET receipt = '{"version":1,"stage":"complete"}'::jsonb
        WHERE session_id = $1 AND turn_id = $2`,
      [turn.sessionId, turn.turnId],
    );
    await expect(loadTurnSettlement(pool, turn)).rejects.toThrow(InvalidTurnSettlementRowError);
  });

  test("a turn of several assistant blocks settles against its own last reply", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    // One turn emits one row per assistant text block (`agent/events.ts`), so a
    // tool-using turn has several. The settlement belongs to the block the user
    // reads as the answer — the turn's last — which is where the transcript
    // hangs the recovery notice.
    const finalBlockId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 3, 'assistant', 'message', '{"type":"message","role":"assistant","text":"done"}'::jsonb, NOW())`,
      [finalBlockId, turn.sessionId],
    );
    await markPending(pool, turn);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(finalBlockId);
  });

  test("a subagent's message inside the turn is never bound as the turn's reply", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    // A subagent's text is persisted as an ordinary assistant message and sits
    // inside the turn's span, often after the answer. It belongs to a nested
    // run the transcript renders separately, so it is not the reply the
    // settlement is about and must never carry the notice.
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, subagent_id, created_at)
       VALUES ($1, $2, 3, 'assistant', 'message', '{"type":"message","role":"assistant","text":"sub"}'::jsonb, 'sub-1', NOW())`,
      [randomUUID(), turn.sessionId],
    );
    await markPending(pool, turn);
    expect((await loadTurnSettlement(pool, turn))?.replyMessageId).toBe(turn.replyMessageId);
  });

  test("a zero-text turn anchors itself and never borrows a later turn's reply", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const silent = { sessionId: turn.sessionId, turnId: randomUUID() };
    const later = { sessionId: turn.sessionId, turnId: randomUUID() };
    // `silent` is submitted and answers nothing; `later` then replies. A mark
    // for `silent` must use its own non-visible user anchor, never the later
    // assistant reply.
    for (const [seq, id, role, type] of [
      [3, silent.turnId, "user", "message"],
      [4, later.turnId, "user", "message"],
      [5, randomUUID(), "assistant", "message"],
    ] as const) {
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, $3, $4, $5, '{"type":"message","role":"assistant","text":"ok"}'::jsonb, NOW())`,
        [id, turn.sessionId, seq, role, type],
      );
    }
    await markPending(pool, silent);
    expect((await loadTurnSettlement(pool, silent))?.replyMessageId).toBe(silent.turnId);
  });

  test("settlements are retained with their session and removed with it", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await markPending(pool, turn);
    await pool.query(`DELETE FROM agent_sessions WHERE id = $1`, [turn.sessionId]);
    expect(await loadTurnSettlement(pool, turn)).toBeNull();
  });
});
