import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { finalizeSessionAndTaskWithMessage } from "@/agent/session-finalize.ts";
import { claimStudioRetryAfterPersonalFailure } from "@/api/lib/agent-turn-submit-inputs.ts";
import { loadStandingTurnSelection } from "@/api/lib/standing-turn-selection.ts";
import { MEMORY_MUTATION_GRANT_HEADER } from "@/memory/memory-broker-contract.ts";
import { resolveMemoryBrokerCapability } from "@/memory/memory-turn-capability.ts";
import { createProjectTransferService } from "@/projects/project-transfer-service.ts";
import { resolveTransferAction } from "@/projects/transfer-turn-capability.ts";
import { handleMemoryProxy } from "@/sandbox/proxy/memory.ts";
import { handleTransferProxy } from "@/sandbox/proxy/transfer.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { materializeRuntimeManualSkills } from "../runtime-manual-skill-materialization.ts";

/**
 * A person's answer to an agent question (`next_turn` mode) starts a turn keyed
 * by the `agent_answer` row. These run the real queries that resolve "the
 * current user turn" against such a turn.
 */
const DB_AVAILABLE = await isDbReachable();
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function seedAnswerTurn(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const answerId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'answer', $2)`, [teamId, `answer-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `answer-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'answer', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  const author = { id: userId, name: "test", email: `answer-${userId}@test.local` };
  const rows: Array<[string, number, string, string, unknown]> = [
    [randomUUID(), 1, "user", "message", { type: "message", role: "user", text: "Build it", author }],
    [
      randomUUID(),
      2,
      "assistant",
      "agent_question",
      { type: "agent_question", questionId: "q1", question: "Which color?" },
    ],
    [answerId, 3, "user", "agent_answer", { type: "agent_answer", questionId: "q1", text: "Blue", author }],
  ];
  for (const [id, seq, role, type, content] of rows) {
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())`,
      [id, sessionId, seq, role, type, JSON.stringify(content)],
    );
  }
  return { userId, taskId, sessionId, answerId };
}

describe.skipIf(!DB_AVAILABLE)("a turn started on a person's answer to an agent question", () => {
  test("loads its skill projection instead of crashing the job", async () => {
    const pool = await getTestPool();
    const turn = await seedAnswerTurn(pool);
    const cwdPath = await mkdtemp(join(tmpdir(), "answer-turn-"));
    roots.push(cwdPath);

    await expect(
      materializeRuntimeManualSkills({
        pool,
        cwdPath,
        taskId: turn.taskId,
        messageId: turn.answerId,
        bindings: [],
        chatContextRoot: null,
      }),
    ).resolves.toBeUndefined();
  });

  test("can be retried on Awesomic credits after the person's own account failed it", async () => {
    const pool = await getTestPool();
    const turn = await seedAnswerTurn(pool);
    const selectionId = randomUUID();
    await pool.query(
      `INSERT INTO provider_auth_selections (
         id, agent_session_id, message_id, provider, auth_source,
         actor_user_id_snapshot, account_id_snapshot, account_label_snapshot,
         auth_epoch_snapshot, funding_source
       )
       VALUES ($1, $2, $3, 'claude', 'user_subscription', $4, $5, 'Personal', $6, 'personal_subscription')`,
      [selectionId, turn.sessionId, turn.answerId, turn.userId, randomUUID(), randomUUID()],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, created_at)
       VALUES ($1, $2, 4, 'system', 'lifecycle', $3::jsonb, $4, NOW())`,
      [
        randomUUID(),
        turn.sessionId,
        JSON.stringify({
          type: "lifecycle",
          status: "error",
          provider: "claude",
          auth_source: "user_subscription",
          error_code: "provider_limit",
        }),
        turn.answerId,
      ],
    );

    const claim = await claimStudioRetryAfterPersonalFailure(pool, {
      sessionId: turn.sessionId,
      provider: "claude",
      sourceMessageId: null,
      attemptMessageId: randomUUID(),
    });

    expect(claim).toMatchObject({ selectionId, sourceMessageId: turn.answerId, newlyClaimed: true });
  });
});

const CAPABILITY_SECRET = "answer-turn-capability-secret-000000001";
const PROXY_BASE_URL = "https://studio.example";

/**
 * A transfer chat whose turn asked the person a question, and the answer that
 * queued its own turn. The rows are linked the way `agent-question.ts` links a
 * real answer: the question row names its card and its answer row.
 */
async function seedTransferAnswerTurn(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'transfer', $2)`, [teamId, `transfer-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `transfer-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [userId, teamId]);
  const turn = await createProjectTransferService(pool).createTransferJob({
    userId,
    teamId,
    externalContent: `transfer source ${randomUUID()}`,
    includeProjects: true,
    executionContext: { provider: "cursor", requestedProvider: "cursor", model: "cursor/auto" },
  });
  await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [turn.sessionId]);
  const questionId = randomUUID();
  const askedId = randomUUID();
  const answerId = randomUUID();
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 2, 'assistant', 'agent_question', $3::jsonb, NOW())`,
    [askedId, turn.sessionId, JSON.stringify({ type: "agent_question", questionId, question: "Which projects?" })],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 3, 'user', 'agent_answer', $3::jsonb, NOW())`,
    [
      answerId,
      turn.sessionId,
      JSON.stringify({ type: "agent_answer", questionId, text: "All of them", author: { id: userId } }),
    ],
  );
  await pool.query(
    `INSERT INTO pending_agent_questions
       (id, session_id, task_id, header, question, status, asked_message_id, answered_message_id, answered_at)
     VALUES ($1, $2, $3, 'Projects', 'Which projects?', 'answered', $4, $5, NOW())`,
    [questionId, turn.sessionId, turn.taskId, askedId, answerId],
  );
  return { ...turn, userId, teamId, answerId };
}

function transferRequest(token: string, sourceKey: string): Request {
  return new Request(`${PROXY_BASE_URL}/proxy/transfer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "create_project", input: { name: "Imported", source_key: sourceKey } }),
  });
}

describe.skipIf(!DB_AVAILABLE)("a transfer chat's turn started on the person's answer", () => {
  test("keeps the transfer and Memory tools the person's own message granted", async () => {
    const pool = await getTestPool();
    const turn = await seedTransferAnswerTurn(pool);
    const answerTurn = {
      sessionId: turn.sessionId,
      taskId: turn.taskId,
      messageId: turn.answerId,
      secret: CAPABILITY_SECRET,
      proxyBaseUrl: PROXY_BASE_URL,
    };

    const transfer = await resolveTransferAction(pool, answerTurn);
    expect(transfer?.broker?.token).toBeDefined();
    const created = await handleTransferProxy(transferRequest(transfer?.broker?.token ?? "", "answer-turn"), {
      pool,
      transferCapabilitySecret: CAPABILITY_SECRET,
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ created: true });

    const memory = await resolveMemoryBrokerCapability(pool, answerTurn);
    expect(memory?.token).toBeDefined();
    const saved = await handleMemoryProxy(
      new Request(`${PROXY_BASE_URL}/proxy/memory`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${memory?.token ?? ""}`,
          [MEMORY_MUTATION_GRANT_HEADER]: memory?.mutationGrant ?? "",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "save",
          input: { consent: "explicit_current_user_request", category: "profile", content: "Runs a design studio" },
        }),
      }),
      { pool, memoryCapabilitySecret: CAPABILITY_SECRET },
    );
    expect(saved.status).toBe(200);
    // The saved Memory is credited to the transfer that the person's typed message authorized.
    const link = await pool.query<{ source_message_id: string }>(
      `SELECT source_message_id::text FROM memory_transfer_saves WHERE transfer_action_id = $1`,
      [turn.actionId],
    );
    expect(link.rows).toEqual([{ source_message_id: turn.messageId }]);
  });

  test("loses them for an answer no question resolves, and once the person sends a newer message", async () => {
    const pool = await getTestPool();
    const turn = await seedTransferAnswerTurn(pool);
    const answerTurn = {
      sessionId: turn.sessionId,
      taskId: turn.taskId,
      messageId: turn.answerId,
      secret: CAPABILITY_SECRET,
      proxyBaseUrl: PROXY_BASE_URL,
    };
    const token = (await resolveTransferAction(pool, answerTurn))?.broker?.token ?? "";
    const memoryToken = (await resolveMemoryBrokerCapability(pool, answerTurn))?.token ?? "";
    expect(token).not.toBe("");
    expect(memoryToken).not.toBe("");

    const strayAnswerId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 4, 'user', 'agent_answer', $3::jsonb, NOW())`,
      [
        strayAnswerId,
        turn.sessionId,
        JSON.stringify({ type: "agent_answer", questionId: randomUUID(), text: "x", author: { id: turn.userId } }),
      ],
    );
    await expect(resolveTransferAction(pool, { ...answerTurn, messageId: strayAnswerId })).resolves.toBeNull();
    await expect(resolveMemoryBrokerCapability(pool, { ...answerTurn, messageId: strayAnswerId })).resolves.toBeNull();

    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 5, 'user', 'message', $3::jsonb, NOW())`,
      [
        randomUUID(),
        turn.sessionId,
        JSON.stringify({ type: "message", role: "user", text: "newer", author: { id: turn.userId } }),
      ],
    );
    await expect(resolveTransferAction(pool, answerTurn)).resolves.toBeNull();
    await expect(resolveMemoryBrokerCapability(pool, answerTurn)).resolves.toBeNull();
    const replay = await handleTransferProxy(transferRequest(token, "after-newer"), {
      pool,
      transferCapabilitySecret: CAPABILITY_SECRET,
    });
    expect(replay.status).toBe(403);
    const memoryReplay = await handleMemoryProxy(memoryListRequest(memoryToken), {
      pool,
      memoryCapabilitySecret: CAPABILITY_SECRET,
    });
    expect(memoryReplay.status).toBe(403);
  });

  test("never lends them to an answer someone other than the message's author wrote", async () => {
    const pool = await getTestPool();
    const turn = await seedTransferAnswerTurn(pool);
    const answerTurn = {
      sessionId: turn.sessionId,
      taskId: turn.taskId,
      messageId: turn.answerId,
      secret: CAPABILITY_SECRET,
      proxyBaseUrl: PROXY_BASE_URL,
    };
    const transferToken = (await resolveTransferAction(pool, answerTurn))?.broker?.token ?? "";
    const memoryToken = (await resolveMemoryBrokerCapability(pool, answerTurn))?.token ?? "";
    expect(transferToken).not.toBe("");
    expect(memoryToken).not.toBe("");

    // Anyone who can edit a chat can answer its question; that answer carries their own name.
    await pool.query(
      `UPDATE agent_messages SET content = jsonb_set(content, '{author}', jsonb_build_object('id', $2::text))
        WHERE id = $1`,
      [turn.answerId, randomUUID()],
    );
    await expect(resolveTransferAction(pool, answerTurn)).resolves.toBeNull();
    await expect(resolveMemoryBrokerCapability(pool, answerTurn)).resolves.toBeNull();
    const transferReplay = await handleTransferProxy(transferRequest(transferToken, "other-author"), {
      pool,
      transferCapabilitySecret: CAPABILITY_SECRET,
    });
    expect(transferReplay.status).toBe(403);
    const memoryReplay = await handleMemoryProxy(memoryListRequest(memoryToken), {
      pool,
      memoryCapabilitySecret: CAPABILITY_SECRET,
    });
    expect(memoryReplay.status).toBe(403);

    // An answer that names no author never resolves either.
    await pool.query(`UPDATE agent_messages SET content = content - 'author' WHERE id = $1`, [turn.answerId]);
    await expect(resolveTransferAction(pool, answerTurn)).resolves.toBeNull();
    await expect(resolveMemoryBrokerCapability(pool, answerTurn)).resolves.toBeNull();
  });
});

function memoryListRequest(token: string): Request {
  return new Request(`${PROXY_BASE_URL}/proxy/memory`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "list", input: {} }),
  });
}

/**
 * Readers that deliberately stay on the person's typed message. These pass
 * before and after the change: they pin the decision, so a later widening to
 * the answer row fails here instead of in a chat.
 */
describe.skipIf(!DB_AVAILABLE)("an answer turn's owning typed turn", () => {
  test("Continue and comment sends keep the tier the person picked, which an answer row never records", async () => {
    const pool = await getTestPool();
    const turn = await seedAnswerTurn(pool);
    await pool.query(
      `UPDATE agent_messages
          SET content = content || '{"executionContext":{"provider":"claude","model":"claude-sonnet-5","reasoningEffort":"high"}}'::jsonb
        WHERE session_id = $1 AND seq = 1`,
      [turn.sessionId],
    );
    await pool.query(
      `UPDATE agent_messages
          SET content = content || '{"executionContext":{"provider":"claude","studioMediaPolicy":{"kind":"standard"}}}'::jsonb
        WHERE id = $1`,
      [turn.answerId],
    );

    expect(await loadStandingTurnSelection(pool, turn.sessionId)).toMatchObject({
      model: "claude-sonnet-5",
      reasoningEffort: "high",
    });
  });

  test("Stop's interrupted row is filed under the typed turn the session's claim names", async () => {
    const pool = await getTestPool();
    const turn = await seedAnswerTurn(pool);
    const root = await pool.query<{ id: string }>(`SELECT id FROM agent_messages WHERE session_id = $1 AND seq = 1`, [
      turn.sessionId,
    ]);
    const rootId = root.rows[0]?.id ?? null;
    await pool.query(
      `UPDATE agent_sessions
          SET status = 'running', provider_options = jsonb_build_object('studio_turn_claim_message_id', $2::text)
        WHERE id = $1`,
      [turn.sessionId, rootId],
    );
    const lifecycle: AgentEventEnvelope = {
      id: randomUUID(),
      session_id: turn.sessionId,
      seq: 0,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "interrupted" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };

    const stopped = await finalizeSessionAndTaskWithMessage(pool, {
      sessionId: turn.sessionId,
      taskId: turn.taskId,
      status: "interrupted",
      lifecycle,
      expectedStatus: "running",
    });

    expect(stopped.flipped).toBe(true);
    expect(stopped.envelope.parent_id).toBe(rootId);
  });
});
