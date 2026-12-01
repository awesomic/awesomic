/**
 * End-to-end proof for the settlement notice on the REST transcript path:
 * real rows in `agent_turn_settlements` and `agent_turn_bridge_diagnoses`,
 * the real `loadTaskConversationRows` statement, and the real display
 * projection that also owns `sanitizeTaskConversationError`.
 *
 * A unit test on the projection alone cannot show this. The notice has to be
 * joined to the right reply by the id bound at mark time, and it has to arrive
 * at the wire unrewritten — the failure mode that made #1720 invisible was
 * exactly a value that passed its unit test and was flattened in the product.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { serializeTaskConversationRow, type TaskConversationDisplayItem } from "../task-conversation-display.ts";
import { loadTaskConversationRows } from "../task-conversation-query.ts";
import { buildTurnSettlementPublicReceipt, serializeTurnSettlementPublicReceipt } from "../turn-settlement-notice.ts";
import {
  buildWorkspaceSettlementReceipt,
  serializeWorkspaceSettlementReceipt,
  type WorkspaceSettlementReceipt,
} from "../workspace-settlement-receipt.ts";

const DB_AVAILABLE = await isDbReachable();
const SUPPORT_ID = "0123456789abcdef";

interface SeededTurn {
  taskId: string;
  sessionId: string;
  turnId: string;
  replyMessageId: string;
}

async function seedTurn(pool: PgPool): Promise<SeededTurn> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const replyMessageId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'notice', $2)`, [teamId, `notice-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `notice-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'notice', $2, $3)`, [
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
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Test"}'::jsonb, NOW())`,
    [turnId, sessionId],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 2, 'assistant', 'message', '{"type":"message","role":"assistant","text":"Here is the layout."}'::jsonb, NOW())`,
    [replyMessageId, sessionId],
  );
  return { taskId, sessionId, turnId, replyMessageId };
}

async function insertSettlement(
  pool: PgPool,
  turn: SeededTurn,
  input: { state: string; resumeAttempts: number; receipt?: WorkspaceSettlementReceipt },
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_turn_settlements
       (session_id, turn_id, state, reply_message_id, resume_attempts, receipt, public_receipt)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
    [
      turn.sessionId,
      turn.turnId,
      input.state,
      turn.replyMessageId,
      input.resumeAttempts,
      input.receipt === undefined ? null : serializeWorkspaceSettlementReceipt(input.receipt),
      input.receipt === undefined
        ? null
        : serializeTurnSettlementPublicReceipt(buildTurnSettlementPublicReceipt(input.receipt)),
    ],
  );
}

async function insertDiagnosis(pool: PgPool, turn: SeededTurn): Promise<void> {
  await pool.query(
    `INSERT INTO agent_turn_bridge_diagnoses
       (session_id, turn_id, support_id, diagnosis_version, primary_recorded_at, direction, phase, reason,
        secondary_action, secondary_first_at, secondary_count)
     VALUES ($1, $2, $3, 1, NOW(), 'pull', 'host_context_apply', 'host_apply_failed',
             'provider_replay_refused', NOW(), 2)`,
    [turn.sessionId, turn.turnId, SUPPORT_ID],
  );
}

async function projectTranscript(pool: PgPool, taskId: string): Promise<TaskConversationDisplayItem[]> {
  const page = await loadTaskConversationRows(pool, { taskId, limit: 50 });
  return page.rows.flatMap((row) => {
    const item = serializeTaskConversationRow(row, { includeAuthor: true });
    return item ? [item] : [];
  });
}

function assistantReply(
  items: readonly TaskConversationDisplayItem[],
): Extract<TaskConversationDisplayItem, { type: "message" }> {
  const reply = items.find((item) => item.type === "message" && item.role === "assistant");
  if (!reply || reply.type !== "message") throw new Error("expected an assistant reply in the transcript");
  return reply;
}

describe.skipIf(!DB_AVAILABLE)("task conversation settlement notice", () => {
  test("a failed settlement reaches the wire with its real cause, not generic copy", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await insertSettlement(pool, turn, { state: "settlement_failed", resumeAttempts: 1 });
    await insertDiagnosis(pool, turn);

    const items = await projectTranscript(pool, turn.taskId);
    const reply = assistantReply(items);

    expect(reply.id).toBe(turn.replyMessageId);
    expect(reply.settlement).toEqual({
      state: "settlement_failed",
      support_id: SUPPORT_ID,
      primary: { phase: "host_context_apply", reason: "host_apply_failed" },
      secondary: { action: "provider_replay_refused", count: 2 },
    });
    // The reply itself is untouched, and no generic failure sentence appears.
    expect(reply.text).toBe("Here is the layout.");
    expect(JSON.stringify(items)).not.toContain("Please retry.");
  });

  test("a large durable receipt stays out of history while bounded public truth remains", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const paths = Array.from({ length: 75 }, (_, index) => `generated/file-${String(index).padStart(2, "0")}.txt`);
    const durableOnlyPaths = Array.from({ length: 1_000 }, (_, index) => `private/durable-only-${index}.txt`);
    const receipt = buildWorkspaceSettlementReceipt({
      pull: {
        status: "incomplete",
        manifestComplete: true,
        truncation: null,
        changedPaths: paths,
        deletedPaths: [],
        skipped: [{ reason: "oversized", count: 75, paths }],
      },
      projectFiles: {
        status: "completed",
        mode: "successful",
        manifest: [...paths, ...durableOnlyPaths].map((path) => ({ path, deleted: false, kind: "file" as const })),
        syncedPaths: paths,
        updatedPaths: paths,
        deletedPaths: [],
        skipped: [{ reason: "unchanged", count: 1, paths: ["README.md"] }],
      },
      publications: {
        status: "failed",
        artifacts: [
          {
            path: "site/index.html",
            status: "published",
            publishId: "publish-rest",
            url: "https://example.test/site",
          },
        ],
        failures: [{ path: "site/preview.html", message: "raw backend detail must stay private" }],
      },
    });
    await insertSettlement(pool, turn, { state: "settlement_failed", resumeAttempts: 1, receipt });

    const rawPage = await loadTaskConversationRows(pool, { taskId: turn.taskId, limit: 50 });
    const rawReply = rawPage.rows.find((candidate) => candidate.id === turn.replyMessageId);
    expect(JSON.stringify(rawReply?.settlement)).not.toContain("durable-only");
    const settlement = assistantReply(await projectTranscript(pool, turn.taskId)).settlement;
    const sample = paths.slice(0, 20);
    expect(settlement?.receipt).toEqual({
      published: [{ path: "site/index.html", url: "https://example.test/site" }],
      published_count: 1,
      published_omitted_count: 0,
      publication_failures: [{ path: "site/preview.html", reason: "publication_failed" }],
      publication_failures_count: 1,
      publication_failures_omitted_count: 0,
      synced: { count: 75, paths: sample, paths_omitted_count: 55 },
      skipped: [
        {
          source: "pull",
          reason: "too_large",
          count: 75,
          count_certainty: "exact",
          paths: sample,
          paths_omitted_count: 55,
        },
        {
          source: "project_files",
          reason: "already_saved",
          count: 1,
          count_certainty: "exact",
          paths: ["README.md"],
          paths_omitted_count: 0,
        },
      ],
      loss: { certainty: "known", known_count: 75, known_paths: sample, known_paths_omitted_count: 55 },
    });
    expect(JSON.stringify(settlement)).not.toContain("raw backend detail");
    expect(JSON.stringify(settlement)).not.toContain("durable-only");
  });

  test("a turn recovery finished is reported as settled on that exact reply", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await insertSettlement(pool, turn, { state: "settled", resumeAttempts: 1 });

    const reply = assistantReply(await projectTranscript(pool, turn.taskId));
    expect(reply.settlement).toEqual({
      state: "settled",
      support_id: null,
      primary: null,
      secondary: null,
    });
  });

  test("an ordinary settled turn adds nothing to the transcript", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await insertSettlement(pool, turn, { state: "settled", resumeAttempts: 0 });

    const items = await projectTranscript(pool, turn.taskId);
    expect(assistantReply(items).settlement).toBeUndefined();
    for (const item of items) expect(item).not.toHaveProperty("settlement");
  });

  test("a missing public projection yields a generic notice without consulting the durable receipt", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    await insertSettlement(pool, turn, { state: "settlement_failed", resumeAttempts: 1 });
    await pool.query(
      `UPDATE agent_turn_settlements
          SET receipt = $3::jsonb,
              public_receipt = NULL
        WHERE session_id = $1 AND turn_id = $2`,
      [
        turn.sessionId,
        turn.turnId,
        serializeWorkspaceSettlementReceipt(
          buildWorkspaceSettlementReceipt({
            pull: {
              status: "failed",
              manifestComplete: false,
              truncation: null,
              changedPaths: [],
              deletedPaths: [],
              skipped: [{ reason: "transfer_failed", count: 1, paths: ["private-path.txt"] }],
            },
            projectFiles: {
              status: "pending",
              mode: "failed",
              manifest: [{ path: "private-path.txt", deleted: false, kind: "file" }],
              syncedPaths: [],
              updatedPaths: [],
              deletedPaths: [],
              skipped: [],
            },
            publications: { status: "pending", artifacts: [], failures: [] },
          }),
        ),
      ],
    );

    const reply = assistantReply(await projectTranscript(pool, turn.taskId));
    expect(reply.settlement).toEqual({
      state: "settlement_failed",
      support_id: null,
      primary: null,
      secondary: null,
    });
    expect(JSON.stringify(reply)).not.toContain("private-path.txt");
  });

  test("a turn with no settlement row at all adds nothing", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    expect(assistantReply(await projectTranscript(pool, turn.taskId)).settlement).toBeUndefined();
  });

  /**
   * The binding that makes the notice safe: two identical submissions are two
   * turns with two replies, and the settlement belongs to exactly one of them.
   * Nothing here may match on text, ordering, or timestamp.
   */
  test("two identical submissions do not share one notice", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const secondTurnId = randomUUID();
    const secondReplyId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 3, 'user', 'message', '{"type":"message","role":"user","text":"Test"}'::jsonb, NOW())`,
      [secondTurnId, turn.sessionId],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 4, 'assistant', 'message', '{"type":"message","role":"assistant","text":"Here is the layout."}'::jsonb, NOW())`,
      [secondReplyId, turn.sessionId],
    );
    await insertSettlement(pool, turn, { state: "settlement_failed", resumeAttempts: 1 });

    const items = await projectTranscript(pool, turn.taskId);
    const replies = items.filter((item) => item.type === "message" && item.role === "assistant");
    expect(replies).toHaveLength(2);
    expect(replies.filter((reply) => "settlement" in reply && reply.settlement !== undefined)).toHaveLength(1);
    expect(replies.find((reply) => reply.id === turn.replyMessageId)).toHaveProperty("settlement");
    expect(replies.find((reply) => reply.id === secondReplyId)).not.toHaveProperty("settlement");
  });

  test("an archived settlement reaches the transcript, because the save never finished", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    // Archived sessions are rendered in the task conversation like any other, so
    // "no transcript to annotate" was never true. A turn still owing settlement
    // when its conversation ended is a turn whose workspace was not saved, and
    // the reply the designer is looking at is the one that says so.
    await insertSettlement(pool, turn, { state: "archived", resumeAttempts: 2 });
    expect(assistantReply(await projectTranscript(pool, turn.taskId)).settlement).toMatchObject({
      state: "archived",
    });
  });

  test("an archived settlement says so even when no redelivery ever resumed it", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    // The ordinary shape: the conversation ended before any redelivery, so the
    // resume counter that silences a plainly settled turn is zero here.
    await insertSettlement(pool, turn, { state: "archived", resumeAttempts: 0 });
    expect(assistantReply(await projectTranscript(pool, turn.taskId)).settlement).toMatchObject({
      state: "archived",
    });
  });
});
