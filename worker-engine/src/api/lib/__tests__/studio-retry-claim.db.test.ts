import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { claimStudioRetryAfterPersonalFailure } from "@/api/lib/agent-turn-submit-inputs.ts";

/**
 * "Retry with Awesomic credits" on a failed personal turn claims that turn's
 * failure through one SQL statement. The worker attributes the failure for both
 * personal sources, so the card offers the retry for both; the claim has to
 * accept both, or the button always answers 400.
 */
const DB_AVAILABLE = await isDbReachable();

async function seedFailedPersonalTurn(
  pool: PgPool,
  authSource: "user_subscription" | "custom_proxy" | "studio",
  // A code whose card offers the Studio retry for either source.
  errorCode = "selection_stale",
) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const messageId = randomUUID();
  const selectionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'retry', $2)`, [teamId, `retry-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `retry-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'retry', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'codex', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, NOW())`,
    [messageId, sessionId, JSON.stringify({ type: "message", role: "user", text: "Build it" })],
  );
  await pool.query(
    `INSERT INTO provider_auth_selections (
       id, agent_session_id, message_id, provider, auth_source,
       actor_user_id_snapshot, account_id_snapshot, account_label_snapshot,
       auth_epoch_snapshot, funding_source, selection_reason
     )
     VALUES ($1, $2, $3, 'codex', $4, $5, $6, $7, $8, $9, $10)`,
    authSource === "studio"
      ? [selectionId, sessionId, messageId, authSource, userId, null, null, null, "studio", "no_eligible_account"]
      : [
          selectionId,
          sessionId,
          messageId,
          authSource,
          userId,
          randomUUID(),
          "Personal",
          randomUUID(),
          "personal_subscription",
          null,
        ],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, created_at)
     VALUES ($1, $2, 2, 'system', 'lifecycle', $3::jsonb, $4, NOW())`,
    [
      randomUUID(),
      sessionId,
      JSON.stringify({
        type: "lifecycle",
        status: "error",
        provider: "codex",
        auth_source: authSource,
        error_code: errorCode,
      }),
      messageId,
    ],
  );
  return { sessionId, messageId, selectionId };
}

describe.skipIf(!DB_AVAILABLE)("Studio-credit retry claim after a failed personal turn", () => {
  for (const authSource of ["user_subscription", "custom_proxy"] as const) {
    test(`claims a ${authSource} failure`, async () => {
      const pool = await getTestPool();
      const turn = await seedFailedPersonalTurn(pool, authSource);

      const claim = await claimStudioRetryAfterPersonalFailure(pool, {
        sessionId: turn.sessionId,
        provider: "codex",
        sourceMessageId: turn.messageId,
        attemptMessageId: randomUUID(),
      });

      expect(claim).toMatchObject({
        selectionId: turn.selectionId,
        sourceMessageId: turn.messageId,
        newlyClaimed: true,
      });
    });
  }

  // The chat card offers "Retry with Awesomic credits" for an account its organization
  // blocked; the claim must accept that code, or the button answers 400.
  test("claims a failure from an account its organization blocked", async () => {
    const pool = await getTestPool();
    const turn = await seedFailedPersonalTurn(pool, "user_subscription", "org_access_disabled");

    const claim = await claimStudioRetryAfterPersonalFailure(pool, {
      sessionId: turn.sessionId,
      provider: "codex",
      sourceMessageId: turn.messageId,
      attemptMessageId: randomUUID(),
    });

    expect(claim).toMatchObject({ selectionId: turn.selectionId, newlyClaimed: true });
  });

  // The list is closed: a Studio-funded failure has no personal turn to retry.
  test("refuses a Studio-funded failure", async () => {
    const pool = await getTestPool();
    const turn = await seedFailedPersonalTurn(pool, "studio");

    await expect(
      claimStudioRetryAfterPersonalFailure(pool, {
        sessionId: turn.sessionId,
        provider: "codex",
        sourceMessageId: turn.messageId,
        attemptMessageId: randomUUID(),
      }),
    ).rejects.toThrow("Studio retry requires the latest failed personal turn.");
  });
});
