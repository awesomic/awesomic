import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import { AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION, createAgentSessionStore } from "../session.ts";
import {
  AgentSessionRetryLimitError,
  claimAgentSessionForRetryOnClient,
  compensateAgentSessionRetryOnClient,
} from "../session-retry.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "../workspace.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedTask(pool: PgPool): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'retry-session', $2)`, [
    teamId,
    `retry-session-${teamId}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'retry-session', $3)`,
    [userId, `retry-session-${userId}@test.local`, teamId],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by)
     VALUES ($1, 'retry session test', $2, $3)`,
    [taskId, teamId, userId],
  );
  return taskId;
}

async function withClient<T>(pool: PgPool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await run(client);
  } finally {
    client.release();
  }
}

describe.skipIf(!DB_AVAILABLE)("agent/session-retry — exhausted session topology", () => {
  let pool: PgPool;
  let store: ReturnType<typeof createAgentSessionStore>;

  beforeAll(async () => {
    pool = await getTestPool();
    store = createAgentSessionStore(pool);
  });

  test("refuses an explicit retry for an exhausted archived source without creating a fresh session", async () => {
    const taskId = await seedTask(pool);
    try {
      const source = await store.getOrCreate({
        taskId,
        provider: "claude",
        cwdPath: "/tmp/retry-exhausted-source",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'archived',
                failure_count = 3,
                turn_count = 8,
                provider_session_id = 'provider-thread-exhausted'
          WHERE id = $1`,
        [source.id],
      );

      await expect(
        withClient(pool, (client) =>
          claimAgentSessionForRetryOnClient(client, {
            taskId,
            sourceSessionId: source.id,
            provider: "claude",
            cwdPath: "/tmp/retry-exhausted-fresh",
            turnId: randomUUID(),
          }),
        ),
      ).rejects.toBeInstanceOf(AgentSessionRetryLimitError);

      expect(await store.getById(source.id)).toMatchObject({
        status: "archived",
        failure_count: 3,
        turn_count: 8,
        provider_session_id: "provider-thread-exhausted",
      });
      const sessions = await pool.query<{ id: string }>(`SELECT id FROM agent_sessions WHERE task_id = $1`, [taskId]);
      expect(sessions.rows).toEqual([{ id: source.id }]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("compensation removes a provider-switch session and restores the exact source, task, and compaction request", async () => {
    const taskId = await seedTask(pool);
    const compactRequestedAt = "2026-07-28T18:01:02.123456Z";
    try {
      const source = await store.getOrCreate({
        taskId,
        provider: "claude",
        cwdPath: "/tmp/retry-compensation-source",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 2,
                turn_count = 5,
                provider_session_id = 'provider-thread-to-restore',
                provider_options = '{"preserve":"exact"}'::jsonb,
                compact_requested_at = $2::timestamptz
          WHERE id = $1`,
        [source.id, compactRequestedAt],
      );
      await pool.query(`UPDATE tasks SET status = 'failed' WHERE id = $1`, [taskId]);

      const claim = await withClient(pool, (client) =>
        claimAgentSessionForRetryOnClient(client, {
          taskId,
          sourceSessionId: source.id,
          provider: "codex",
          cwdPath: "/tmp/retry-compensation-fresh",
          turnId: randomUUID(),
        }),
      );
      if (claim.alreadyRunning || !claim.compensation) throw new Error("expected compensable fresh retry");
      expect(claim.expiredCompactionEvent?.content).toMatchObject({
        reason: "provider_changed",
        requestId: compactRequestedAt,
      });

      await withClient(pool, (client) => compensateAgentSessionRetryOnClient(client, claim.compensation, null));

      expect(await store.getById(claim.session.id)).toBeNull();
      expect(await store.getById(source.id)).toMatchObject({
        status: "error",
        failure_count: 2,
        turn_count: 5,
        provider_session_id: "provider-thread-to-restore",
        provider_options: { preserve: "exact" },
      });
      const state = await pool.query<{
        task_status: string;
        compact_requested_at: string | null;
        expiry_count: string;
      }>(
        `SELECT t.status AS task_status,
                to_char(s.compact_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                  AS compact_requested_at,
                (
                  SELECT COUNT(*)::text
                    FROM agent_messages m
                   WHERE m.session_id = s.id
                     AND m.message_type = 'error'
                ) AS expiry_count
           FROM tasks t
           JOIN agent_sessions s ON s.task_id = t.id
          WHERE t.id = $1`,
        [taskId],
      );
      expect(state.rows[0]).toEqual({
        task_status: "failed",
        compact_requested_at: compactRequestedAt,
        expiry_count: "0",
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("same-session Retry persists its own terminal bundle and rejects a delayed prior turn", async () => {
    const taskId = await seedTask(pool);
    try {
      const source = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/retry-terminal-evidence" });
      const originalId = randomUUID();
      const retryId = randomUUID();
      const appendUser = async (id: string, seq: number) =>
        store.appendMessage({
          id,
          session_id: source.id,
          seq,
          role: "user",
          message_type: "message",
          content: { type: "message", role: "user", text: "same user request" },
          parent_id: null,
          subagent_id: null,
          created_at: new Date(),
        });
      const bundle = (turnId: string, message: string) => ({
        sessionId: source.id,
        taskId,
        turnId,
        status: "error" as const,
        turnOutcome: { failed: true },
        messages: [
          {
            idempotencyKey: "terminal-error",
            session_id: source.id,
            role: "system" as const,
            message_type: "error" as const,
            content: { type: "error" as const, message, recoverable: true },
            parent_id: turnId,
            subagent_id: null,
            created_at: new Date(),
          },
        ],
      });
      await appendUser(originalId, 1);
      await store.setStatus(source.id, "running");
      expect(await store.settleTerminalBundle?.(bundle(originalId, "first attempt failed"))).toMatchObject({
        ownsTerminalSettlement: true,
      });
      const claimed = await withClient(pool, (client) =>
        claimAgentSessionForRetryOnClient(client, {
          taskId,
          sourceSessionId: source.id,
          provider: "claude",
          cwdPath: source.cwd_path,
          turnId: retryId,
        }),
      );
      expect(claimed.session.id).toBe(source.id);
      await appendUser(retryId, 3);
      await store.setStatus(source.id, "running");
      expect(await store.settleTerminalBundle?.(bundle(originalId, "first attempt failed"))).toMatchObject({
        ownsTerminalSettlement: false,
      });
      expect((await store.getById(source.id))?.status).toBe("running");
      expect(await store.settleTerminalBundle?.(bundle(retryId, "retry failed differently"))).toMatchObject({
        ownsTerminalSettlement: true,
      });
      const transcript = await store.loadMessages(source.id);
      expect(transcript.filter((row) => row.message_type === "error").map((row) => row.content)).toEqual([
        { type: "error", message: "first attempt failed", recoverable: true },
        { type: "error", message: "retry failed differently", recoverable: true },
      ]);
      expect(await store.getById(source.id)).toMatchObject({ turn_count: 2, failure_count: 2 });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("keeps a below-threshold active source in the same session", async () => {
    const taskId = await seedTask(pool);
    try {
      const source = await store.getOrCreate({
        taskId,
        provider: "claude",
        cwdPath: "/tmp/retry-below-threshold",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 2,
                provider_session_id = 'provider-thread-reused',
                provider_options = jsonb_build_object($2::text, 'stopped-turn-claim')
          WHERE id = $1`,
        [source.id, AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION],
      );

      const claim = await withClient(pool, (client) =>
        claimAgentSessionForRetryOnClient(client, {
          taskId,
          sourceSessionId: source.id,
          provider: "claude",
          cwdPath: "/tmp/retry-below-threshold",
          turnId: "retry-user-message",
        }),
      );

      expect(claim.alreadyRunning).toBe(false);
      expect(claim.session).toMatchObject({
        id: source.id,
        status: "queued",
        failure_count: 2,
        provider_session_id: "provider-thread-reused",
      });
      expect(claim.session.provider_options.studio_turn_claim_message_id).toBe("retry-user-message");
      // A new turn, a new claim: the stopped turn's worker must not mistake the retry for itself.
      const nonce = claim.session.provider_options[AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION];
      expect(typeof nonce).toBe("string");
      expect(nonce).not.toBe("stopped-turn-claim");
      expect(claim.compensation).toMatchObject({
        retrySessionId: source.id,
        retrySessionWasCreated: false,
        displacedSessionPriorState: null,
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("retry compensation restores a Fable 5.1 thread cleared for an older Claude model", async () => {
    const taskId = await seedTask(pool);
    try {
      const source = await store.getOrCreate({
        taskId,
        provider: "claude",
        cwdPath: "/tmp/retry-fable-downgrade",
      });
      const priorOptions = {
        preserve: "retry-provider-state",
        studio_provider_session_model: "claude-fable-5-1",
      };
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 2,
                requested_model = 'claude-fable-5-1',
                provider_session_id = 'provider-thread-fable-51',
                provider_options = $2::jsonb
          WHERE id = $1`,
        [source.id, JSON.stringify(priorOptions)],
      );

      const claim = await withClient(pool, (client) =>
        claimAgentSessionForRetryOnClient(client, {
          taskId,
          sourceSessionId: source.id,
          provider: "claude",
          cwdPath: "/tmp/retry-fable-downgrade",
          requestedModel: "claude-sonnet-5",
          turnId: randomUUID(),
        }),
      );
      if (claim.alreadyRunning || !claim.compensation) throw new Error("expected a compensable retry claim");
      expect(claim.session).toMatchObject({
        id: source.id,
        provider_session_id: null,
        requested_model: "claude-sonnet-5",
      });
      expect(claim.session.provider_options).toEqual({
        preserve: "retry-provider-state",
        [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: expect.any(String),
        studio_turn_claim_message_id: expect.any(String),
      });

      await withClient(pool, (client) => compensateAgentSessionRetryOnClient(client, claim.compensation, null));

      expect(await store.getById(source.id)).toMatchObject({
        status: "error",
        failure_count: 2,
        requested_model: "claude-fable-5-1",
        provider_session_id: "provider-thread-fable-51",
        provider_options: priorOptions,
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("creates a fresh canonical session when an explicit retry switches providers", async () => {
    const taskId = await seedTask(pool);
    const artifactsRoot = `/tmp/session-retry-provider-${randomUUID()}`;
    const projectId = await enableMigratedProjectForTask(pool, taskId);
    const canonicalCwd = resolveProjectWorkspacePath(projectId, artifactsRoot);
    try {
      const source = await store.getOrCreate({ taskId, provider: "claude", cwdPath: canonicalCwd });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error', failure_count = 1, provider_session_id = 'claude-thread'
          WHERE id = $1`,
        [source.id],
      );

      const claim = await withClient(pool, (client) =>
        claimAgentSessionForRetryOnClient(client, {
          taskId,
          sourceSessionId: source.id,
          provider: "codex",
          cwdPath: canonicalCwd,
          artifactsRoot,
          turnId: randomUUID(),
        }),
      );

      expect(claim.alreadyRunning).toBe(false);
      expect(claim.session).toMatchObject({
        provider: "codex",
        provider_session_id: null,
        cwd_path: canonicalCwd,
        status: "queued",
      });
      expect(claim.session.id).not.toBe(source.id);
      expect(await store.getById(source.id)).toMatchObject({
        provider: "claude",
        provider_session_id: "claude-thread",
        cwd_path: canonicalCwd,
        status: "archived",
      });
    } finally {
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    }
  });

  test("fails closed without archiving busy work whose cwd conflicts with the claim", async () => {
    const taskId = await seedTask(pool);
    try {
      const source = await store.getOrCreate({
        taskId,
        provider: "claude",
        cwdPath: "/tmp/retry-busy",
      });
      await pool.query(`UPDATE agent_sessions SET status = 'running', failure_count = 3 WHERE id = $1`, [source.id]);

      await expect(
        withClient(pool, (client) =>
          claimAgentSessionForRetryOnClient(client, {
            taskId,
            sourceSessionId: source.id,
            provider: "claude",
            cwdPath: "/tmp/retry-busy-new",
            turnId: randomUUID(),
          }),
        ),
      ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED" });
      const sessions = await pool.query<{ id: string; status: string }>(
        `SELECT id, status FROM agent_sessions WHERE task_id = $1`,
        [taskId],
      );
      expect(sessions.rows).toEqual([{ id: source.id, status: "running" }]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("replaces a legacy retry source with a canonical session without carrying provider state", async () => {
    const taskId = await seedTask(pool);
    const artifactsRoot = `/tmp/session-retry-${randomUUID()}`;
    const legacyCwd = resolveTaskWorkspacePath(taskId, artifactsRoot);
    const projectId = await enableMigratedProjectForTask(pool, taskId);
    try {
      const source = await store.getOrCreate({ taskId, provider: "claude", cwdPath: legacyCwd });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error', failure_count = 1, provider_session_id = 'legacy-provider-thread'
          WHERE id = $1`,
        [source.id],
      );

      const claim = await withClient(pool, (client) =>
        claimAgentSessionForRetryOnClient(client, {
          taskId,
          sourceSessionId: source.id,
          provider: "claude",
          cwdPath: legacyCwd,
          artifactsRoot,
          turnId: randomUUID(),
        }),
      );

      expect(claim.alreadyRunning).toBe(false);
      expect(claim.session).toMatchObject({
        cwd_path: resolveProjectWorkspacePath(projectId, artifactsRoot),
        provider_session_id: null,
        status: "queued",
      });
      expect(claim.session.id).not.toBe(source.id);
      expect(await store.getById(source.id)).toMatchObject({
        status: "archived",
        cwd_path: legacyCwd,
        provider_session_id: "legacy-provider-thread",
      });
    } finally {
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    }
  });

  test("rejects inconsistent migrated retry authority before changing session topology", async () => {
    const taskId = await seedTask(pool);
    const projectId = await enableMigratedProjectForTask(pool, taskId);
    try {
      await pool.query(`UPDATE projects SET workspace_model_enabled = FALSE WHERE id = $1`, [projectId]);
      const source = await store.getOrCreate({ taskId, provider: "claude", cwdPath: `/tmp/${taskId}` });
      await pool.query(`UPDATE agent_sessions SET status = 'error' WHERE id = $1`, [source.id]);

      await expect(
        withClient(pool, (client) =>
          claimAgentSessionForRetryOnClient(client, {
            taskId,
            sourceSessionId: source.id,
            provider: "claude",
            cwdPath: `/tmp/${taskId}`,
            turnId: randomUUID(),
          }),
        ),
      ).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
        message: expect.stringContaining("authority is inconsistent"),
      });
      expect(await store.getById(source.id)).toMatchObject({ status: "error", cwd_path: `/tmp/${taskId}` });
    } finally {
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    }
  });
});

async function enableMigratedProjectForTask(pool: PgPool, taskId: string): Promise<string> {
  const authority = await pool.query<{ team_id: string; created_by: string }>(
    `SELECT team_id, created_by FROM tasks WHERE id = $1`,
    [taskId],
  );
  const row = authority.rows[0];
  if (!row) throw new Error("retry task authority missing");
  const projectId = randomUUID();
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, workspace_model_enabled, created_by)
     VALUES ($1, $2, 'retry-project', $3, TRUE, $4)`,
    [projectId, row.team_id, `retry-project-${projectId}`, row.created_by],
  );
  await pool.query(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [taskId, projectId]);
  await pool.query(
    `INSERT INTO project_workspace_rollout_state (project_id, operation_id, origin, state, enabled_at)
     VALUES ($1, $2, 'migrated_project', 'enabled', NOW())`,
    [projectId, randomUUID()],
  );
  return projectId;
}
