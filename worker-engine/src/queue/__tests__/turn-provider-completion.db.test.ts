import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { buildWorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { commitCompletedTurnProviderReply } from "../turn-provider-completion.ts";
import { loadTurnSettlement } from "../turn-settlement-store.ts";

const DB_AVAILABLE = await isDbReachable();
const pendingReceipt = buildWorkspaceSettlementReceipt({
  pull: {
    status: "not_required",
    manifestComplete: true,
    truncation: null,
    changedPaths: [],
    deletedPaths: [],
    skipped: [],
  },
  projectFiles: {
    status: "pending",
    mode: "successful",
    manifest: [{ path: "index.html", deleted: false, kind: "file" }],
    syncedPaths: [],
    updatedPaths: [],
    deletedPaths: [],
    skipped: [],
  },
  publications: { status: "pending", artifacts: [], failures: [] },
});

async function seedTurn(pool: PgPool, purpose: "task_execution" | "human_briefing" = "task_execution") {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'completion', $2)`, [
    teamId,
    `completion-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `completion-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'completion', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, purpose)
     VALUES ($1, $2, 'cursor', $3, 'running', $4)`,
    [sessionId, taskId, `/tmp/${taskId}`, purpose],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Fix it"}'::jsonb, NOW())`,
    [turnId, sessionId],
  );
  return { sessionId, turnId };
}

/** Append the question an asking turn raised and the answer row a person submitted. */
async function seedQuestionAnswer(pool: PgPool, sessionId: string, questionSeq: number) {
  const questionMessageId = randomUUID();
  const answerTurnId = randomUUID();
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $3, $4, 'assistant', 'agent_question', '{"type":"agent_question"}'::jsonb, NOW()),
            ($2, $3, $4 + 1, 'user', 'agent_answer',
             '{"type":"agent_answer","selectedOptionIds":[],"selectedOptions":[],"freeText":"trends","text":"trends"}'::jsonb,
             NOW())`,
    [questionMessageId, answerTurnId, sessionId, questionSeq],
  );
  return answerTurnId;
}

function reply(sessionId: string, seq: number, text: string): AgentEventEnvelope {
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

describe.skipIf(!DB_AVAILABLE)("turn provider completion", () => {
  test("invokes the settlement hook only for Human briefing sessions", async () => {
    const pool = await getTestPool();
    const ordinaryTurn = await seedTurn(pool);
    const humanTurn = await seedTurn(pool, "human_briefing");
    const invokedFor: string[] = [];
    const settlementHook = async (_client: unknown, assistantText: string) => {
      invokedFor.push(assistantText);
      return `settled: ${assistantText}`;
    };

    await commitCompletedTurnProviderReply({
      pool,
      ...ordinaryTurn,
      messages: [reply(ordinaryTurn.sessionId, 2, "ordinary")],
      receipt: pendingReceipt,
      settlementHook,
    });
    await commitCompletedTurnProviderReply({
      pool,
      ...humanTurn,
      messages: [reply(humanTurn.sessionId, 2, "human")],
      receipt: pendingReceipt,
      settlementHook,
    });

    expect(invokedFor).toEqual(["human"]);
    const stored = await pool.query<{ session_id: string; text: string }>(
      `SELECT session_id, content->>'text' AS text
         FROM agent_messages
        WHERE session_id = ANY($1::uuid[]) AND role = 'assistant'
        ORDER BY session_id`,
      [[ordinaryTurn.sessionId, humanTurn.sessionId]],
    );
    expect(Object.fromEntries(stored.rows.map((row) => [row.session_id, row.text]))).toEqual({
      [ordinaryTurn.sessionId]: "ordinary",
      [humanTurn.sessionId]: "settled: human",
    });
  });

  test("commits every durable assistant reply with its settlement receipt", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const messages = [
      reply(turn.sessionId, 2, "I checked the layout."),
      reply(turn.sessionId, 3, "The header is fixed."),
    ];

    await commitCompletedTurnProviderReply({ pool, ...turn, messages, receipt: pendingReceipt });

    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_pending",
      replyMessageId: messages[1]?.id,
      receipt: pendingReceipt,
    });
    const stored = await pool.query<{ text: string }>(
      `SELECT content->>'text' AS text FROM agent_messages WHERE session_id = $1 AND role = 'assistant' ORDER BY seq`,
      [turn.sessionId],
    );
    expect(stored.rows.map((row) => row.text)).toEqual(["I checked the layout.", "The header is fixed."]);
  });

  test("commits a queued question-answer turn against its own reply", async () => {
    const pool = await getTestPool();
    const asked = await seedTurn(pool);
    const answerTurn = { sessionId: asked.sessionId, turnId: await seedQuestionAnswer(pool, asked.sessionId, 2) };
    const answerReply = reply(asked.sessionId, 4, "Sorting trends newest first.");

    await commitCompletedTurnProviderReply({ pool, ...answerTurn, messages: [answerReply], receipt: pendingReceipt });

    expect(await loadTurnSettlement(pool, answerTurn)).toMatchObject({
      state: "settlement_pending",
      replyMessageId: answerReply.id,
      receipt: pendingReceipt,
    });
  });

  test("a live-answered question stays inside the asking turn's reply span", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    // The host-SDK lane appends the answer row mid-turn and the asking turn
    // keeps replying after it, so an answer row must not fence that reply.
    await seedQuestionAnswer(pool, turn.sessionId, 2);
    const finalReply = reply(turn.sessionId, 4, "Done with your choice.");

    await commitCompletedTurnProviderReply({ pool, ...turn, messages: [finalReply], receipt: pendingReceipt });

    expect(await loadTurnSettlement(pool, turn)).toMatchObject({ replyMessageId: finalReply.id });
  });

  test("atomically commits a completed zero-text turn against its non-visible user anchor", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);

    await commitCompletedTurnProviderReply({ pool, ...turn, messages: [], receipt: pendingReceipt });

    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_pending",
      replyMessageId: turn.turnId,
      receipt: pendingReceipt,
    });
    const assistants = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM agent_messages WHERE session_id = $1 AND role = 'assistant'`,
      [turn.sessionId],
    );
    expect(assistants.rows[0]?.count).toBe("0");
  });

  test("atomically commits a failed file-effect manifest with failed projection authority", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const failedReceipt = buildWorkspaceSettlementReceipt({
      ...pendingReceipt,
      projectFiles: {
        ...pendingReceipt.projectFiles,
        mode: "failed",
        manifest: [
          { path: "draft.txt", deleted: false, kind: "file" },
          { path: "removed", deleted: true, kind: "directory" },
        ],
      },
    });

    await commitCompletedTurnProviderReply({ pool, ...turn, messages: [], receipt: failedReceipt });

    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      state: "settlement_pending",
      replyMessageId: turn.turnId,
      receipt: {
        stage: "failed",
        projectFiles: { mode: "failed", manifest: failedReceipt.projectFiles.manifest },
      },
    });
  });

  test("a nested-only completion anchors settlement to the user turn without UI misattachment", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const nestedReply = {
      ...reply(turn.sessionId, 2, "This belongs to a nested agent."),
      subagent_id: "child-agent",
    };

    await commitCompletedTurnProviderReply({ pool, ...turn, messages: [nestedReply], receipt: pendingReceipt });

    expect(await loadTurnSettlement(pool, turn)).toMatchObject({
      replyMessageId: turn.turnId,
      receipt: pendingReceipt,
    });
  });

  test("rolls back assistant replies when the user-turn anchor does not exist", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const message = reply(turn.sessionId, 2, "This must roll back.");

    await expect(
      commitCompletedTurnProviderReply({
        pool,
        sessionId: turn.sessionId,
        turnId: randomUUID(),
        messages: [message],
        receipt: pendingReceipt,
      }),
    ).rejects.toThrow("provider completion did not resolve a durable assistant reply");

    const stored = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM agent_messages WHERE session_id = $1 AND role = 'assistant'`,
      [turn.sessionId],
    );
    expect(stored.rows[0]?.count).toBe("0");
    expect(await loadTurnSettlement(pool, turn)).toBeNull();
  });

  test("refuses a nested or wrong-role row as the zero-text provider-complete anchor", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const wrongRoleId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 2, 'assistant', 'message', '{"type":"message","role":"assistant","text":"not a turn"}'::jsonb, NOW())`,
      [wrongRoleId, turn.sessionId],
    );

    await expect(
      commitCompletedTurnProviderReply({
        pool,
        sessionId: turn.sessionId,
        turnId: wrongRoleId,
        messages: [],
        receipt: pendingReceipt,
      }),
    ).rejects.toThrow("provider completion did not resolve a durable assistant reply");
    expect(await loadTurnSettlement(pool, { sessionId: turn.sessionId, turnId: wrongRoleId })).toBeNull();
  });
});
