import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { deriveAgentMessageId } from "@/agent/turn-start.ts";
import type { SubmitAgentTurnDeps, submitAgentTurn } from "@/api/lib/agent-turn-submit.ts";
import { hashPassword } from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { createTaskForActor } from "@/tasks/create-task-for-actor.ts";
import { createPersonalKey } from "../store.ts";
import { RunsService } from "./runs.ts";

const DB_REACHABLE = await isDbReachable();
const RESOURCE = "https://studio.example/mcp";

describe("connect run admission against PostgreSQL", () => {
  test.skipIf(!DB_REACHABLE)(
    "10 starts admit exactly 3 without empty tasks; retries dedupe; 20 starts hold at most 2 admission clients",
    async () => {
      const pool = await getTestPool();
      const nonce = randomUUID();
      const fixture = await createFixture(pool, nonce);
      let activeAdmissionClients = 0;
      let maxAdmissionClients = 0;
      const trackedPool = {
        query: pool.query.bind(pool),
        async connect() {
          const client = await pool.connect();
          activeAdmissionClients += 1;
          maxAdmissionClients = Math.max(maxAdmissionClients, activeAdmissionClients);
          let released = false;
          return new Proxy(client, {
            get(target, property, receiver) {
              if (property !== "release") return Reflect.get(target, property, receiver);
              return (destroy?: boolean) => {
                if (!released) {
                  released = true;
                  activeAdmissionClients -= 1;
                }
                return target.release(destroy);
              };
            },
          });
        },
      } as unknown as PgPool;
      const service = new RunsService(
        trackedPool,
        { store: {} as never, queue: {} as never, bus: {} as never },
        {
          createTask: (async (_pool: PgPool, input: Parameters<typeof createTaskForActor>[1]) => {
            if (!input.taskId) throw new Error("connect run fixture requires a deterministic task id");
            const inserted = await pool.query<{ id: string }>(
              `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source)
               VALUES ($1, $2, 'draft', $3, $4, $5, 'agent')
               ON CONFLICT (id) DO NOTHING RETURNING id`,
              [input.taskId, input.title, fixture.teamId, fixture.userId, input.projectId],
            );
            return { taskId: input.taskId, created: inserted.rowCount === 1, task: {} as never };
          }) as never,
          submit: (async (_deps: SubmitAgentTurnDeps, input: Parameters<typeof submitAgentTurn>[1]) => {
            if (!input.idempotencyKey) throw new Error("connect run fixture requires an idempotency key");
            const messageId = deriveAgentMessageId(input.taskId, input.idempotencyKey);
            const existing = await pool.query<{ session_id: string }>(
              "SELECT session_id::text FROM agent_messages WHERE id = $1",
              [messageId],
            );
            if (existing.rows[0]) {
              return {
                kind: "replay",
                messageId,
                sessionId: existing.rows[0].session_id,
                queued: true,
                replay: true,
              };
            }
            const sessionId = randomUUID();
            await pool.query(
              `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
               VALUES ($1, $2, 'claude', '/tmp/connect-run-db', 'queued')`,
              [sessionId, input.taskId],
            );
            await pool.query(
              `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
               VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
              [
                messageId,
                sessionId,
                JSON.stringify({ type: "message", role: "user", text: input.message, author: input.author }),
              ],
            );
            await pool.query(
              `INSERT INTO usage_records
                 (session_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, cost_usd_source)
               VALUES ($1, $2, $3, 'token', 'fixture', 1, 1, 0.001, 'local_estimate')`,
              [sessionId, fixture.userId, fixture.teamId],
            );
            return { kind: "accepted", messageId, sessionId, queued: true, replay: false };
          }) as never,
        },
      );

      try {
        const ten = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) =>
            service.createChat(fixture.principal, {
              project_id: fixture.projectId,
              message: `Draft external launch concept ${index}`,
            }),
          ),
        );
        expect(ten.filter(({ status }) => status === "fulfilled")).toHaveLength(3);
        expect(
          ten.filter((item) => item.status === "rejected" && (item.reason as { code?: string }).code === "run_limit"),
        ).toHaveLength(7);
        expect(
          Number(
            (
              await pool.query<{ count: string }>(
                "SELECT count(*)::text AS count FROM tasks WHERE project_id = $1 AND created_by = $2",
                [fixture.projectId, fixture.userId],
              )
            ).rows[0]?.count,
          ),
        ).toBe(3);

        await pool.query(
          "UPDATE agent_sessions SET status = 'idle' WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)",
          [fixture.projectId],
        );
        const before = await counts(pool, fixture.projectId);
        await Promise.allSettled(
          Array.from({ length: 5 }, () =>
            service.createChat(fixture.principal, {
              project_id: fixture.projectId,
              message: "Create one idempotent product brief",
            }),
          ),
        );
        const after = await counts(pool, fixture.projectId);
        expect(after.tasks - before.tasks).toBe(1);
        expect(after.messages - before.messages).toBe(1);
        expect(after.billing - before.billing).toBe(1);

        await pool.query(
          "UPDATE agent_sessions SET status = 'idle' WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)",
          [fixture.projectId],
        );
        await Promise.allSettled(
          Array.from({ length: 20 }, (_, index) =>
            service.createChat(fixture.principal, {
              project_id: fixture.projectId,
              message: `Bound the admission pool ${index}`,
            }),
          ),
        );
        expect(maxAdmissionClients).toBeLessThanOrEqual(2);
        expect(activeAdmissionClients).toBe(0);
      } finally {
        await pool.query("DELETE FROM projects WHERE id = $1", [fixture.projectId]);
        await pool.query("DELETE FROM users WHERE id = $1", [fixture.userId]);
        await pool.query("DELETE FROM teams WHERE id = $1", [fixture.teamId]);
      }
    },
    30_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "a run whose session timestamp has microseconds is still the latest run, not superseded",
    async () => {
      const pool = await getTestPool();
      const fixture = await createFixture(pool, randomUUID());
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const messageId = randomUUID();
      await pool.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source)
         VALUES ($1, 'Microsecond run', 'draft', $2, $3, $4, 'agent')`,
        [taskId, fixture.teamId, fixture.userId, fixture.projectId],
      );
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, created_at)
         VALUES ($1, $2, 'claude', '/tmp/connect-run-db', 'running', '2026-10-07 12:00:00.123456+00')`,
        [sessionId, taskId],
      );
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"Draft a deck"}'::jsonb)`,
        [messageId, sessionId],
      );
      const service = new RunsService(pool, { store: {} as never, queue: {} as never, bus: {} as never });
      try {
        const run = await service.getAgentRun(fixture.principal, { agent_run_id: messageId, wait_seconds: 0 });
        expect(run.status).toBe("running");
      } finally {
        await pool.query("DELETE FROM tasks WHERE project_id = $1", [fixture.projectId]);
        await pool.query("DELETE FROM projects WHERE id = $1", [fixture.projectId]);
        await pool.query("DELETE FROM users WHERE id = $1", [fixture.userId]);
        await pool.query("DELETE FROM teams WHERE id = $1", [fixture.teamId]);
      }
    },
    30_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "a start that fails after creating its chat archives that empty chat and never an existing one",
    async () => {
      const pool = await getTestPool();
      const fixture = await createFixture(pool, randomUUID());
      const existingTaskId = randomUUID();
      await pool.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source)
         VALUES ($1, 'Existing chat', 'draft', $2, $3, $4, 'agent')`,
        [existingTaskId, fixture.teamId, fixture.userId, fixture.projectId],
      );
      const service = new RunsService(
        pool,
        { store: {} as never, queue: {} as never, bus: {} as never },
        {
          createTask: (async (_pool: PgPool, input: Parameters<typeof createTaskForActor>[1]) => {
            if (!input.taskId) throw new Error("fixture requires a deterministic task id");
            const inserted = await pool.query(
              `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source)
               VALUES ($1, $2, 'draft', $3, $4, $5, 'agent')
               ON CONFLICT (id) DO NOTHING RETURNING id`,
              [input.taskId, input.title, fixture.teamId, fixture.userId, input.projectId],
            );
            return { taskId: input.taskId, created: inserted.rowCount === 1, task: {} as never };
          }) as never,
          submit: (async () => {
            throw new Error("queue unavailable");
          }) as never,
        },
      );
      try {
        await expect(
          service.createChat(fixture.principal, { project_id: fixture.projectId, message: "Draft a launch deck" }),
        ).rejects.toThrow("queue unavailable");
        const visible = await pool.query<{ id: string }>(
          "SELECT id::text FROM tasks WHERE project_id = $1 AND archived_at IS NULL",
          [fixture.projectId],
        );
        expect(visible.rows.map((row) => row.id)).toEqual([existingTaskId]);
      } finally {
        await pool.query("DELETE FROM tasks WHERE project_id = $1", [fixture.projectId]);
        await pool.query("DELETE FROM projects WHERE id = $1", [fixture.projectId]);
        await pool.query("DELETE FROM users WHERE id = $1", [fixture.userId]);
        await pool.query("DELETE FROM teams WHERE id = $1", [fixture.teamId]);
      }
    },
    30_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "projects terminal evidence per run window and hides workspace bootstrap files",
    async () => {
      const pool = await getTestPool();
      const fixture = await createFixture(pool, randomUUID());
      const start = "2026-10-09T12:00:00.000Z";
      const answerAt = "2026-10-09T12:00:01.000Z";
      const nextAt = "2026-10-09T12:00:02.000Z";
      const service = new RunsService(pool, { store: {} as never, queue: {} as never, bus: {} as never });
      try {
        const completed = await insertRunFixture(pool, fixture, "idle", start);
        await insertMessage(pool, completed.sessionId, 2, "assistant", "message", "First answer", answerAt);
        await insertMessage(pool, completed.sessionId, 3, "user", "message", "Follow-up", nextAt);
        await insertProjectFile(pool, fixture.projectId, "README.md", answerAt);
        await insertProjectFile(pool, fixture.projectId, "workspace-seed.json", answerAt);
        const opencode = await pool.query<{ id: string }>(
          "INSERT INTO project_folders (project_id, name) VALUES ($1, '.opencode') RETURNING id::text AS id",
          [fixture.projectId],
        );
        const skills = await pool.query<{ id: string }>(
          "INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'skills') RETURNING id::text AS id",
          [fixture.projectId, opencode.rows[0]?.id],
        );
        await insertProjectFile(pool, fixture.projectId, "SKILL.md", answerAt, skills.rows[0]?.id ?? null);

        const earlier = await service.getAgentRun(fixture.principal, {
          agent_run_id: completed.messageId,
          wait_seconds: 0,
        });
        expect(earlier).toMatchObject({
          status: "completed",
          final_message: "First answer",
          note: "A newer message followed this run.",
        });
        expect(earlier.changed_files?.map((file) => file.path)).toEqual(["README.md"]);

        const failed = await insertRunFixture(pool, fixture, "error", "2026-10-09T12:10:00.000Z");
        await insertMessage(
          pool,
          failed.sessionId,
          2,
          "system",
          "error",
          "Preferred artifact target is missing",
          "2026-10-09T12:10:01.000Z",
        );
        await insertMessage(pool, failed.sessionId, 3, "system", "lifecycle", null, "2026-10-09T12:10:02.000Z");
        await insertProjectFile(pool, fixture.projectId, "failure-proof.md", "2026-10-09T12:10:01.000Z");
        const failedRun = await service.getAgentRun(fixture.principal, {
          agent_run_id: failed.messageId,
          wait_seconds: 0,
        });
        expect(failedRun).toMatchObject({
          status: "failed",
          reason: "Preferred artifact target is missing",
        });
        expect(failedRun.changed_files?.map((file) => file.path)).toContain("failure-proof.md");

        const cancelled = await insertRunFixture(pool, fixture, "interrupted", "2026-10-09T12:20:00.000Z");
        await insertProjectFile(pool, fixture.projectId, "cancelled-proof.md", "2026-10-09T12:20:01.000Z");
        const cancelledRun = await service.getAgentRun(fixture.principal, {
          agent_run_id: cancelled.messageId,
          wait_seconds: 0,
        });
        expect(cancelledRun.status).toBe("cancelled");
        expect(cancelledRun.changed_files?.map((file) => file.path)).toContain("cancelled-proof.md");

        const interrupted = await insertRunFixture(pool, fixture, "error", "2026-10-09T12:30:00.000Z");
        const interruptedRun = await service.getAgentRun(fixture.principal, {
          agent_run_id: interrupted.messageId,
          wait_seconds: 0,
        });
        expect(interruptedRun.reason).toBe("The run was interrupted before it finished.");
      } finally {
        await pool.query("DELETE FROM projects WHERE id = $1", [fixture.projectId]);
        await pool.query("DELETE FROM users WHERE id = $1", [fixture.userId]);
        await pool.query("DELETE FROM teams WHERE id = $1", [fixture.teamId]);
      }
    },
    30_000,
  );
});

async function insertRunFixture(
  pool: PgPool,
  fixture: Awaited<ReturnType<typeof createFixture>>,
  status: "idle" | "error" | "interrupted",
  createdAt: string,
) {
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const messageId = randomUUID();
  await pool.query(
    `INSERT INTO tasks (id, title, status, team_id, created_by, project_id, source)
     VALUES ($1, 'Projection fixture', 'draft', $2, $3, $4, 'agent')`,
    [taskId, fixture.teamId, fixture.userId, fixture.projectId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, created_at, updated_at)
     VALUES ($1, $2, 'claude', '/tmp/connect-run-db', $3, $4, $4)`,
    [sessionId, taskId, status, createdAt],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, $4)`,
    [messageId, sessionId, JSON.stringify({ type: "message", role: "user", text: "Start" }), createdAt],
  );
  return { taskId, sessionId, messageId };
}

async function insertMessage(
  pool: PgPool,
  sessionId: string,
  seq: number,
  role: "user" | "assistant" | "system",
  messageType: "message" | "error" | "lifecycle",
  text: string | null,
  createdAt: string,
) {
  const content = text === null ? { type: messageType } : { type: messageType, role, text };
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [randomUUID(), sessionId, seq, role, messageType, JSON.stringify(content), createdAt],
  );
}

async function insertProjectFile(
  pool: PgPool,
  projectId: string,
  name: string,
  updatedAt: string,
  parentFolderId: string | null = null,
) {
  await pool.query(
    `INSERT INTO project_files
       (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, updated_at)
     VALUES ($1, $2, 'file', $3, 'text/markdown', 10, $4, 'active', $5)`,
    [projectId, parentFolderId, name, `/tmp/connect-${randomUUID()}`, updatedAt],
  );
}

async function createFixture(pool: PgPool, nonce: string) {
  const team = await pool.query<{ id: string }>(
    "INSERT INTO teams (name, slug) VALUES ('Connect runs', $1) RETURNING id",
    [`connect-runs-${nonce}`],
  );
  const teamId = team.rows[0]?.id;
  if (!teamId) throw new Error("connect run fixture did not create a team");
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, email_verified, team_id, role)
     VALUES ($1, $2, 'Connect Runner', TRUE, $3, 'user') RETURNING id`,
    [`connect-runs-${nonce}@example.test`, await hashPassword("test-password"), teamId],
  );
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error("connect run fixture did not create a user");
  await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')", [userId, teamId]);
  const project = await pool.query<{ id: string }>(
    `INSERT INTO projects (team_id, name, slug, visibility, status, created_by)
     VALUES ($1, 'Connect run project', $2, 'private', 'active', $3) RETURNING id`,
    [teamId, `connect-runs-${nonce}`, userId],
  );
  const key = await createPersonalKey(pool, {
    userId,
    label: "Connect DB",
    scopes: ["read", "chat"],
    resource: RESOURCE,
  });
  const projectId = project.rows[0]?.id;
  if (!projectId) throw new Error("connect run fixture did not create a project");
  return {
    teamId,
    userId,
    projectId,
    principal: {
      grantId: key.key.id,
      kind: "personal_key" as const,
      userId,
      teamId,
      userRole: "user" as const,
      scopes: new Set(["read", "chat"] as const),
      clientLabel: "Connect DB",
    },
  };
}

async function counts(pool: PgPool, projectId: string) {
  const result = await pool.query<{ tasks: string; messages: string; billing: string }>(
    `SELECT count(DISTINCT task.id)::text AS tasks,
            count(DISTINCT message.id)::text AS messages,
            count(DISTINCT usage.id)::text AS billing
       FROM tasks task
       LEFT JOIN agent_sessions session ON session.task_id = task.id
       LEFT JOIN agent_messages message ON message.session_id = session.id AND message.role = 'user'
       LEFT JOIN usage_records usage ON usage.session_id = session.id
      WHERE task.project_id = $1`,
    [projectId],
  );
  const row = result.rows[0];
  if (!row) throw new Error("connect run count query returned no row");
  return { tasks: Number(row.tasks), messages: Number(row.messages), billing: Number(row.billing) };
}
