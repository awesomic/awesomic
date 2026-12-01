import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { finalizeSessionAndTask } from "@/agent/session-finalize.ts";
import type { PgPool } from "@/db/pool.ts";
import { createMemoryService } from "@/memory/memory-service.ts";
import { resolveMemoryBrokerCapability, verifyMemoryTurnCapability } from "@/memory/memory-turn-capability.ts";
import { enqueueAgentTurn } from "@/queue/agent-worker.ts";
import { createQueueManager } from "@/queue/queue-manager.ts";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { handleTransferProxy } from "@/sandbox/proxy/transfer.ts";
import { CLOUD_RUNNER_API_KEY_ENV, CLOUD_RUNNER_TEMPLATE_ENV } from "@/shared/config.ts";
import { createProjectTransferService } from "../project-transfer-service.ts";
import { resolveTransferAction } from "../transfer-turn-capability.ts";

const DB_AVAILABLE = await isDbReachable();
const TEST_POOL = DB_AVAILABLE
  ? new pg.Pool({
      connectionString: process.env.DATABASE_URL ?? "postgresql://worker:worker_dev@127.0.0.1:5436/worker_engine_test",
      max: 5,
    })
  : null;
const MIGRATION_260 = await Bun.file("src/db/migrations/260-memory-transfer-projects.sql").text();
const MIGRATION_261 = await Bun.file("src/db/migrations/261-memory-transfer-durability.sql").text();
// Settlement mirrors the task's status onto its board work item in the same commit, so the
// fixture schema carries the stage mapping and the work-item tables that sync reads.
const MAP_TASK_STAGE = `${(await Bun.file("src/db/migrations/394-work-items.sql").text()).split("$$;")[0]}$$;`;
const REDIS_DB = 14;
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: 3_000,
  db: REDIS_DB,
});
redis.on("error", () => undefined);

async function canReachRedis(): Promise<boolean> {
  if (!DB_AVAILABLE) return false;
  try {
    if (redis.status === "wait") await redis.connect();
    await redis.ping();
    return true;
  } catch {
    redis.disconnect();
    return false;
  }
}

const REDIS_AVAILABLE = await canReachRedis();
afterAll(async () => {
  redis.disconnect();
  await TEST_POOL?.end();
});

type TransferFixture = {
  pool: PgPool;
  userId: string;
  teamId: string;
};

async function withTransferSchema(run: (fixture: TransferFixture) => Promise<void>): Promise<void> {
  if (!TEST_POOL) throw new Error("PostgreSQL fixture requested without an available database");
  const root = TEST_POOL;
  const schema = `transfer_260_${randomUUID().replaceAll("-", "")}`;
  const setup = await root.connect();
  const userId = randomUUID();
  const teamId = randomUUID();
  try {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await setup.query(`SET search_path TO ${schema}`);
    await setup.query(`CREATE TABLE users(id UUID PRIMARY KEY)`);
    await setup.query(`CREATE TABLE teams(id UUID PRIMARY KEY)`);
    await setup.query(`CREATE TABLE memberships(user_id UUID, team_id UUID, PRIMARY KEY(user_id, team_id))`);
    await setup.query(`CREATE TABLE projects(
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), team_id UUID, name TEXT, slug TEXT, visibility TEXT,
      default_access TEXT, workspace_model_enabled BOOLEAN, created_by UUID, description TEXT
    )`);
    await setup.query(`CREATE TABLE project_runtime_target(
      project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      target TEXT NOT NULL CHECK (target IN ('vercel', '${RUNTIME_PROVIDER_CLOUD_RUNNER}')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await setup.query(`CREATE TABLE tasks(
      id UUID PRIMARY KEY, title TEXT, team_id UUID, created_by UUID, project_id UUID, agent_provider TEXT,
      status TEXT NOT NULL DEFAULT 'pending', assigned_to UUID, source TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await setup.query(MAP_TASK_STAGE);
    await setup.query(`CREATE TABLE work_items(
      id UUID PRIMARY KEY, title TEXT, stage TEXT, assignee_kind TEXT, assignee_user_id UUID, agent_provider TEXT,
      completed_at TIMESTAMPTZ, archived_at TIMESTAMPTZ, version INTEGER NOT NULL DEFAULT 1
    )`);
    await setup.query(
      `CREATE TABLE work_item_chats(work_item_id UUID, chat_id UUID, role TEXT, unlinked_at TIMESTAMPTZ)`,
    );
    await setup.query(`CREATE TABLE work_item_events(
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), work_item_id UUID, actor_user_id UUID, type TEXT,
      source_chat_id UUID, before JSONB, after JSONB, version_after INTEGER
    )`);
    await setup.query(`CREATE TABLE agent_sessions(
      id UUID PRIMARY KEY, task_id UUID, provider TEXT, status TEXT, cwd_path TEXT,
      provider_observed_at TIMESTAMPTZ, provider_operational_failure_kind TEXT,
      provider_options JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await setup.query(`CREATE TABLE agent_messages(
      id UUID PRIMARY KEY, session_id UUID, seq INTEGER, role TEXT, message_type TEXT, content JSONB
    )`);
    // Read when a turn id is an answer to an agent question (`answerOwningUserTurnIdSql`).
    await setup.query(`CREATE TABLE pending_agent_questions(
      id UUID PRIMARY KEY, session_id UUID, status TEXT, asked_message_id UUID, answered_message_id UUID
    )`);
    await setup.query(`CREATE TABLE personal_memory(
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, category TEXT NOT NULL,
      content TEXT NOT NULL, content_digest TEXT NOT NULL, source_kind TEXT NOT NULL,
      source_message_id UUID, revision INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), retired_at TIMESTAMPTZ,
      UNIQUE(user_id, category, content_digest)
    )`);
    await setup.query(`CREATE TABLE personal_memory_versions(
      memory_id UUID, revision INTEGER, category TEXT, content TEXT, source_kind TEXT, source_message_id UUID
    )`);
    await setup.query(`CREATE TABLE personal_memory_state(
      user_id UUID PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await setup.query(`CREATE TABLE runtime_tokens(audience TEXT)`);
    await setup.query(`CREATE TABLE project_workspace_rollout_state(
      project_id UUID PRIMARY KEY, operation_id UUID, cohort_key TEXT, origin TEXT, state TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
      quiesce_started_at TIMESTAMPTZ DEFAULT NOW(), quiesced_at TIMESTAMPTZ, apply_started_at TIMESTAMPTZ,
      applied_at TIMESTAMPTZ, enabled_at TIMESTAMPTZ, rolled_back_at TIMESTAMPTZ, failed_at TIMESTAMPTZ,
      error_code TEXT, report_fingerprint TEXT, retained_copy_status TEXT,
      planned_entry_count INTEGER DEFAULT 0, planned_total_bytes BIGINT DEFAULT 0
    )`);
    await setup.query(`CREATE TABLE project_workspace_rollout_events(
      project_id UUID, operation_id UUID, cohort_key TEXT, from_state TEXT, to_state TEXT,
      error_code TEXT, report_fingerprint TEXT, actor_kind TEXT, actor_user_id UUID,
      retained_copy_status TEXT, planned_entry_count INTEGER, planned_total_bytes BIGINT, rollback_source TEXT
    )`);
    await setup.query(MIGRATION_260);
    await setup.query(MIGRATION_261);
    await setup.query(`INSERT INTO users VALUES ($1)`, [userId]);
    await setup.query(`INSERT INTO teams VALUES ($1)`, [teamId]);
    await setup.query(`INSERT INTO memberships VALUES ($1, $2)`, [userId, teamId]);

    const pool = {
      connect: async () => {
        const client = await root.connect();
        await client.query(`SET search_path TO ${schema}`);
        return client;
      },
      query: async (sql: string, params?: unknown[]) => {
        const client = await root.connect();
        try {
          await client.query(`SET search_path TO ${schema}`);
          return await client.query(sql, params);
        } finally {
          client.release();
        }
      },
    } as unknown as PgPool;
    await run({ pool, userId, teamId });
  } finally {
    await setup.query(`SET search_path TO public`);
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    setup.release();
  }
}

function transferInput(userId: string, teamId: string) {
  return {
    userId,
    teamId,
    externalContent: "sanitized concurrent source",
    includeProjects: true,
    executionContext: {
      provider: "cursor",
      requestedProvider: "cursor",
      model: "cursor/auto",
      routingReason: "test",
      routeDecision: { version: 1 },
    },
  };
}

async function resetQueueKeys(): Promise<void> {
  await redis.del("queue:pending", "queue:active_set", "queue:enqueue_times", "queue:latencies");
  for (const pattern of ["queue:job:*", "queue:enqueue_receipt:*", "queue:defer_receipt:*"]) {
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== "0");
  }
}

function loseFirstCommittedEnqueueReply(client: Redis): { redis: Redis; wasLost: () => boolean } {
  let lost = false;
  const wrapped = new Proxy(client, {
    get(target, property) {
      if (property === "eval") {
        return async (script: string, numKeys: number, ...args: (string | number)[]) => {
          const result = await target.eval(script, numKeys, ...args);
          if (numKeys === 5 && !lost) {
            lost = true;
            throw new Error("enqueue reply lost after Redis commit");
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { redis: wrapped, wasLost: () => lost };
}

describe.skipIf(!DB_AVAILABLE)("transfer submission (migrated PostgreSQL)", () => {
  test(`new transfer projects seed ${CLOUD_RUNNER_NAME} only when the provisioning predicate is true`, async () => {
    await withTransferSchema(async ({ pool, userId, teamId }) => {
      const saved = {
        apiKey: process.env[CLOUD_RUNNER_API_KEY_ENV],
        runnerTemplate: process.env[CLOUD_RUNNER_TEMPLATE_ENV],
        controlPlaneUrl: process.env.RUNTIME_CONTROL_PLANE_URL,
      };
      try {
        const service = createProjectTransferService(pool);
        const turn = await service.createTransferJob(transferInput(userId, teamId));
        const projectInput = {
          transferActionId: turn.actionId,
          userId,
          teamId,
          sourceMessageKey: turn.messageId,
          name: `${CLOUD_RUNNER_NAME} transfer`,
          sourceKey: `${RUNTIME_PROVIDER_CLOUD_RUNNER}-transfer`,
        };

        process.env[CLOUD_RUNNER_API_KEY_ENV] = `test-${RUNTIME_PROVIDER_CLOUD_RUNNER}-key`;
        process.env[CLOUD_RUNNER_TEMPLATE_ENV] = "somic-runner@1";
        process.env.RUNTIME_CONTROL_PLANE_URL = "https://studio.example.test";
        const enabled = await service.createProject(projectInput);

        delete process.env[CLOUD_RUNNER_API_KEY_ENV];
        const disabled = await service.createProject({
          ...projectInput,
          name: "Vercel transfer",
          sourceKey: "vercel-transfer",
        });

        const targets = await pool.query<{ project_id: string; target: string }>(
          `SELECT project_id, target FROM project_runtime_target
            WHERE project_id = ANY($1::uuid[]) ORDER BY project_id`,
          [[enabled.project.id, disabled.project.id]],
        );
        expect(targets.rows).toEqual([{ project_id: enabled.project.id, target: RUNTIME_PROVIDER_CLOUD_RUNNER }]);
      } finally {
        if (saved.apiKey === undefined) delete process.env[CLOUD_RUNNER_API_KEY_ENV];
        else process.env[CLOUD_RUNNER_API_KEY_ENV] = saved.apiKey;
        if (saved.runnerTemplate === undefined) delete process.env[CLOUD_RUNNER_TEMPLATE_ENV];
        else process.env[CLOUD_RUNNER_TEMPLATE_ENV] = saved.runnerTemplate;
        if (saved.controlPlaneUrl === undefined) delete process.env.RUNTIME_CONTROL_PLANE_URL;
        else process.env.RUNTIME_CONTROL_PLANE_URL = saved.controlPlaneUrl;
      }
    });
  });

  test("concurrent dispatchers enqueue one transfer turn and mark the outbox once", async () => {
    await withTransferSchema(async ({ pool, userId, teamId }) => {
      const service = createProjectTransferService(pool);
      const turn = await service.createTransferJob(transferInput(userId, teamId));
      let enqueueCalls = 0;
      let releaseFirst!: () => void;
      const firstMayFinish = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstStarted!: () => void;
      const firstDidStart = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      const enqueue = async () => {
        enqueueCalls += 1;
        firstStarted();
        await firstMayFinish;
      };

      const first = service.dispatchTransferJob(turn.actionId, enqueue);
      await firstDidStart;
      const second = service.dispatchTransferJob(turn.actionId, enqueue);
      releaseFirst();

      expect((await Promise.all([first, second])).sort()).toEqual([false, true]);
      expect(enqueueCalls).toBe(1);
      const outbox = await pool.query(
        "SELECT queued_at IS NOT NULL AS queued FROM memory_transfer_outbox WHERE action_id = $1",
        [turn.actionId],
      );
      expect(outbox.rows[0]).toEqual({ queued: true });
    });
  });

  test("an enqueue failure rolls the dispatch claim back for a later retry", async () => {
    await withTransferSchema(async ({ pool, userId, teamId }) => {
      const service = createProjectTransferService(pool);
      const turn = await service.createTransferJob(transferInput(userId, teamId));

      await expect(
        service.dispatchTransferJob(turn.actionId, async () => {
          throw new Error("queue unavailable");
        }),
      ).rejects.toThrow("queue unavailable");
      const pending = await pool.query(
        "SELECT queued_at IS NULL AS pending FROM memory_transfer_outbox WHERE action_id = $1",
        [turn.actionId],
      );
      expect(pending.rows[0]).toEqual({ pending: true });

      await expect(service.dispatchTransferJob(turn.actionId, async () => undefined)).resolves.toBe(true);
      await expect(service.dispatchTransferJob(turn.actionId, async () => undefined)).resolves.toBe(false);
    });
  });

  test("concurrent identical submissions create one complete durable turn", async () => {
    await withTransferSchema(async ({ pool, userId, teamId }) => {
      const service = createProjectTransferService(pool);
      const input = transferInput(userId, teamId);
      const [first, second] = await Promise.all([service.createTransferJob(input), service.createTransferJob(input)]);

      expect(first.actionId).toBe(second.actionId);
      expect(first.messageId).toBe(second.messageId);
      const counts = await pool.query(
        `SELECT
          (SELECT COUNT(*)::int FROM memory_transfer_actions) AS actions,
          (SELECT COUNT(*)::int FROM tasks) AS tasks,
          (SELECT COUNT(*)::int FROM agent_sessions) AS sessions,
          (SELECT COUNT(*)::int FROM agent_messages) AS messages,
          (SELECT COUNT(*)::int FROM projects) AS projects,
          (SELECT COUNT(*)::int FROM memory_transfer_outbox) AS outbox`,
      );
      expect(counts.rows[0]).toEqual({ actions: 1, tasks: 1, sessions: 1, messages: 1, projects: 0, outbox: 1 });
      const privacy = await pool.query(`SELECT team_id, created_by FROM tasks WHERE id = $1`, [first.taskId]);
      expect(privacy.rows[0]).toEqual({ team_id: null, created_by: userId });
      const teammateId = randomUUID();
      await pool.query(`INSERT INTO users VALUES ($1)`, [teammateId]);
      await pool.query(`INSERT INTO memberships VALUES ($1, $2)`, [teammateId, teamId]);
      const teammateVisible = await pool.query(
        `SELECT id FROM tasks WHERE id = $1 AND (created_by = $2 OR team_id = $3)`,
        [first.taskId, teammateId, teamId],
      );
      expect(teammateVisible.rows).toHaveLength(0);
      const turn = await pool.query(
        `SELECT s.cwd_path, m.content->'executionContext'->>'provider' AS provider,
                m.content->'executionContext'->>'requestedProvider' AS requested_provider,
                m.content->'executionContext'->>'model' AS model,
                m.content->'executionContext'->'routeDecision'->>'version' AS route_version
           FROM agent_sessions s JOIN agent_messages m ON m.session_id = s.id`,
      );
      expect(turn.rows[0]).toMatchObject({
        provider: "cursor",
        requested_provider: "cursor",
        model: "cursor/auto",
        route_version: "1",
      });
      expect(turn.rows[0].cwd_path).toBe(`/tmp/${first.taskId}`);

      // The worker's turn start: the session runs and the task reads `running`, which is what
      // its settlement later replaces with `completed`.
      await pool.query("UPDATE agent_sessions SET status = 'running' WHERE id = $1", [first.sessionId]);
      await pool.query("UPDATE tasks SET status = 'running' WHERE id = $1", [first.taskId]);
      const capabilitySecret = "transfer-memory-capability-secret-0001";
      const creatorCapability = await resolveMemoryBrokerCapability(pool, {
        sessionId: first.sessionId,
        taskId: first.taskId,
        messageId: first.messageId,
        secret: capabilitySecret,
        proxyBaseUrl: "https://studio.example",
      });
      expect(creatorCapability?.mutationGrant).toBeDefined();
      expect(
        verifyMemoryTurnCapability(creatorCapability?.mutationGrant ?? "", capabilitySecret, {
          sessionId: first.sessionId,
          messageId: first.messageId,
          userId,
        }),
      ).not.toBeNull();
      const creatorTransfer = await resolveTransferAction(pool, {
        sessionId: first.sessionId,
        taskId: first.taskId,
        messageId: first.messageId,
        secret: capabilitySecret,
        proxyBaseUrl: "https://studio.example",
      });
      expect(creatorTransfer?.broker?.token).toBeDefined();
      const activeTransferResponse = await handleTransferProxy(
        new Request("https://studio.example/proxy/transfer", {
          method: "POST",
          headers: {
            authorization: `Bearer ${creatorTransfer?.broker?.token ?? ""}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            action: "create_project",
            input: { name: "Imported project", source_key: "active-turn-project" },
          }),
        }),
        { pool, transferCapabilitySecret: capabilitySecret },
      );
      expect(activeTransferResponse.status).toBe(200);
      expect(await activeTransferResponse.json()).toMatchObject({ created: true });

      await pool.query("DELETE FROM memberships WHERE user_id = $1 AND team_id = $2", [userId, teamId]);
      await expect(
        resolveMemoryBrokerCapability(pool, {
          sessionId: first.sessionId,
          taskId: first.taskId,
          messageId: first.messageId,
          secret: capabilitySecret,
          proxyBaseUrl: "https://studio.example",
        }),
      ).resolves.toBeNull();
      await pool.query("INSERT INTO memberships VALUES ($1, $2)", [userId, teamId]);

      const mismatchedTaskId = randomUUID();
      await pool.query(
        "INSERT INTO tasks (id, title, team_id, created_by, project_id, agent_provider) VALUES ($1, 'other', NULL, $2, NULL, 'cursor')",
        [mismatchedTaskId, userId],
      );
      await pool.query("UPDATE memory_transfer_actions SET task_id = $2 WHERE id = $1", [
        first.actionId,
        mismatchedTaskId,
      ]);
      await expect(
        resolveMemoryBrokerCapability(pool, {
          sessionId: first.sessionId,
          taskId: first.taskId,
          messageId: first.messageId,
          secret: capabilitySecret,
          proxyBaseUrl: "https://studio.example",
        }),
      ).resolves.toBeNull();
      await pool.query("UPDATE memory_transfer_actions SET task_id = $2 WHERE id = $1", [first.actionId, first.taskId]);

      const newerMessageId = randomUUID();
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 2, 'user', 'message', $3)`,
        [
          newerMessageId,
          first.sessionId,
          JSON.stringify({ type: "message", role: "user", text: "newer turn", author: { id: userId } }),
        ],
      );
      await expect(
        resolveMemoryBrokerCapability(pool, {
          sessionId: first.sessionId,
          taskId: first.taskId,
          messageId: first.messageId,
          secret: capabilitySecret,
          proxyBaseUrl: "https://studio.example",
        }),
      ).resolves.toBeNull();
      await expect(
        resolveTransferAction(pool, {
          sessionId: first.sessionId,
          taskId: first.taskId,
          messageId: first.messageId,
          secret: capabilitySecret,
          proxyBaseUrl: "https://studio.example",
        }),
      ).resolves.toBeNull();
      const replayWhileNewer = await handleTransferProxy(
        new Request("https://studio.example/proxy/transfer", {
          method: "POST",
          headers: {
            authorization: `Bearer ${creatorTransfer?.broker?.token ?? ""}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "create_project", input: { name: "Replay", source_key: "replay" } }),
        }),
        { pool, transferCapabilitySecret: capabilitySecret },
      );
      expect(replayWhileNewer.status).toBe(403);
      await pool.query("DELETE FROM agent_messages WHERE id = $1", [newerMessageId]);
      const beforeSettlement = await pool.query(
        `SELECT external_content, completed_at FROM memory_transfer_actions WHERE id = $1`,
        [first.actionId],
      );
      expect(beforeSettlement.rows[0]).toEqual({
        external_content: "sanitized concurrent source",
        completed_at: null,
      });
      await expect(
        finalizeSessionAndTask(pool, {
          sessionId: first.sessionId,
          taskId: first.taskId,
          status: "idle",
        }),
      ).resolves.toEqual({ flipped: true });
      const prepared = await pool.query(
        `SELECT a.external_content, a.completed_at, a.completed_at IS NOT NULL AS source_purged,
                s.status AS session_status, t.status AS task_status
           FROM memory_transfer_actions a
           JOIN agent_sessions s ON s.id = a.session_id
           JOIN tasks t ON t.id = a.task_id`,
      );
      expect(prepared.rows[0]).toMatchObject({
        external_content: null,
        source_purged: true,
        session_status: "idle",
        task_status: "completed",
      });
      const completedAt = prepared.rows[0]?.completed_at;
      await pool.query("UPDATE tasks SET status = 'completed' WHERE id = $1", [first.taskId]);
      const repeatedSettlement = await pool.query(
        "SELECT external_content, completed_at FROM memory_transfer_actions WHERE id = $1",
        [first.actionId],
      );
      expect(repeatedSettlement.rows[0]).toEqual({ external_content: null, completed_at: completedAt });
      const replayAfterSettlement = await handleTransferProxy(
        new Request("https://studio.example/proxy/transfer", {
          method: "POST",
          headers: {
            authorization: `Bearer ${creatorTransfer?.broker?.token ?? ""}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "create_project", input: { name: "Replay", source_key: "replay" } }),
        }),
        { pool, transferCapabilitySecret: capabilitySecret },
      );
      expect(replayAfterSettlement.status).toBe(403);
    });
  });

  test("serializes cross-category transfer duplicates and the twenty-save cap without changing ordinary duplicates", async () => {
    await withTransferSchema(async ({ pool, userId, teamId }) => {
      const turn = await createProjectTransferService(pool).createTransferJob({
        ...transferInput(userId, teamId),
        includeProjects: false,
      });
      const service = createMemoryService(pool);
      const provenance = {
        actionId: turn.actionId,
        teamId,
        sourceMessageId: turn.messageId,
        sourceMessageKey: turn.messageId,
      };
      const first = await service.saveExplicit(userId, "profile", "Product lead", turn.messageId, provenance);
      const repeated = await service.saveExplicit(userId, "preferences", "Product lead", turn.messageId, provenance);
      expect(repeated).toMatchObject({ duplicate: true, item: { id: first.item.id, category: "profile" } });

      const ordinary = await service.saveExplicit(userId, "preferences", "Product lead", null);
      expect(ordinary).toMatchObject({ duplicate: false, item: { category: "preferences" } });
      for (let index = 1; index < 20; index++) {
        await service.saveExplicit(userId, "topics", `Transferred fact ${index}`, turn.messageId, provenance);
      }
      await expect(
        service.saveExplicit(userId, "topics", "Twenty-first transferred fact", turn.messageId, provenance),
      ).rejects.toThrow("transfer_memory_limit_exceeded");

      const counts = await pool.query(
        `SELECT
          (SELECT COUNT(*)::int FROM memory_transfer_saves WHERE transfer_action_id = $1) AS provenance,
          (SELECT COUNT(*)::int FROM personal_memory WHERE user_id = $2) AS memories`,
        [turn.actionId, userId],
      );
      expect(counts.rows[0]).toEqual({ provenance: 20, memories: 21 });
    });
  });
});

describe.skipIf(!DB_AVAILABLE || !REDIS_AVAILABLE)("transfer enqueue redelivery (PostgreSQL and Redis)", () => {
  test("reply loss, retry, and redelivery produce one real idempotent project mutation", async () => {
    await resetQueueKeys();
    await withTransferSchema(async ({ pool, userId, teamId }) => {
      const service = createProjectTransferService(pool);
      const turn = await service.createTransferJob(transferInput(userId, teamId));
      const authorizedOnly = await pool.query("SELECT COUNT(*)::int AS projects FROM projects");
      expect(authorizedOnly.rows[0]).toEqual({ projects: 0 });
      const replyLoss = loseFirstCommittedEnqueueReply(redis);
      const queue = createQueueManager(replyLoss.redis, { global_max_active: 1, poll_interval_ms: 10 });
      const payload = {
        sessionId: turn.sessionId,
        taskId: turn.taskId,
        messageId: turn.messageId,
        queuedUserMessage: "transfer",
      };

      await expect(enqueueAgentTurn(queue, payload)).resolves.toBeUndefined();
      expect(replyLoss.wasLost()).toBe(true);
      await expect(enqueueAgentTurn(queue, payload)).resolves.toBeUndefined();
      expect(await redis.zcard("queue:pending")).toBe(1);
      expect(await redis.exists(`queue:job:${turn.messageId}`)).toBe(1);
      expect(await redis.exists(`queue:enqueue_receipt:${turn.messageId}`)).toBe(1);

      const firstClaim = await queue.dequeue();
      expect(firstClaim?.id).toBe(turn.messageId);
      if (!firstClaim) throw new Error("expected first transfer claim");
      const projectInput = {
        transferActionId: turn.actionId,
        userId,
        teamId,
        sourceMessageKey: turn.messageId,
        name: "Imported project",
        sourceKey: "stable-project",
      };
      const created = await service.createProject(projectInput);

      await queue.nack(firstClaim.id, { delayMs: 0 });
      const redelivery = await queue.dequeue();
      expect(redelivery?.id).toBe(turn.messageId);
      expect(redelivery?.claim_token).not.toBe(firstClaim.claim_token);
      if (!redelivery) throw new Error("expected transfer redelivery");
      const repeated = await service.createProject(projectInput);
      expect(created.created).toBe(true);
      expect(repeated).toMatchObject({ created: false, project: { id: created.project.id } });

      const effects = await pool.query(
        `SELECT
          (SELECT COUNT(*)::int FROM project_creation_provenance WHERE transfer_action_id = $1) AS provenance,
          (SELECT COUNT(*)::int FROM projects p
            JOIN project_creation_provenance provenance ON provenance.project_id = p.id
           WHERE provenance.transfer_action_id = $1) AS projects,
          (SELECT COUNT(*)::int FROM memory_transfer_outbox WHERE action_id = $1) AS outbox`,
        [turn.actionId],
      );
      expect(effects.rows[0]).toEqual({ provenance: 1, projects: 1, outbox: 1 });
      await queue.ack(redelivery.id);
      expect(await redis.exists(`queue:job:${turn.messageId}`)).toBe(0);
    });
  });
});
