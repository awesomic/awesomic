import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool } from "../../__tests__/setup.ts";
import {
  allocateTaskChatContext,
  ensureTaskChatContextInitialized,
  resolveChatContextRoot,
  stagePersistedChatContextDeletion,
} from "../chat-context.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

describeDb("chat context allocation against PostgreSQL", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'chat-context-db', $2)`, [
      teamId,
      `chat-context-db-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'chat-context-db', $3)`,
      [userId, `chat-context-db-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'chat-context-db', $3, 'private', 'edit', $4)`,
      [projectId, teamId, `chat-context-db-${projectId}`, userId],
    );
  });

  afterAll(async () => {
    await pool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("the unique constraint gives two same-title tasks one bare slug", async () => {
    const taskIds: [string, string] = [randomUUID(), randomUUID()];
    for (const taskId of taskIds) {
      await pool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id)
         VALUES ($1, 'Launch page', $2, $3, $4)`,
        [taskId, teamId, userId, projectId],
      );
    }

    const contexts = await withConcurrentConnections(pool, ([first, second]) =>
      Promise.all([
        allocateTaskChatContext(first, { taskId: taskIds[0], projectId, title: "Launch page" }),
        allocateTaskChatContext(second, { taskId: taskIds[1], projectId, title: "Launch page" }),
      ]),
    );

    expect(contexts.map((context) => context.slug).sort()).toEqual(["launch-page", "launch-page-2"]);
  });

  test("two concurrent first-turn inserts for one task converge on one row", async () => {
    const taskId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'Campaign', $2, $3, $4)`,
      [taskId, teamId, userId, projectId],
    );
    const input = { taskId, projectId, title: "Campaign" };

    const [first, second] = await withConcurrentConnections(pool, ([firstPool, secondPool]) =>
      Promise.all([allocateTaskChatContext(firstPool, input), allocateTaskChatContext(secondPool, input)]),
    );
    const rows = await pool.query<{ slug: string }>(`SELECT slug FROM task_chat_contexts WHERE task_id = $1`, [taskId]);

    expect(first).toEqual(second);
    expect(rows.rows).toEqual([{ slug: "campaign" }]);
  });

  test("waits for the task delete lock before reconciling a staged live context", async () => {
    const taskId = randomUUID();
    const testRoot = await mkdtemp(join(tmpdir(), "chat-context-db-delete-lock-"));
    const cwdPath = join(testRoot, "projects", projectId);
    const cleanupRoot = join(testRoot, "delete-queue");
    const contextRoot = resolveChatContextRoot(cwdPath, "delete-lock");
    const deleteClient = await pool.connect();
    let deleteTransactionOpen = false;
    try {
      await mkdir(cwdPath, { recursive: true });
      await pool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id)
         VALUES ($1, 'Campaign', $2, $3, $4)`,
        [taskId, teamId, userId, projectId],
      );
      await pool.query(
        `INSERT INTO task_chat_contexts (task_id, project_id, slug, initialized_at)
         VALUES ($1, $2, 'delete-lock', NOW())`,
        [taskId, projectId],
      );
      await publishTestChatContext(cwdPath, "delete-lock", taskId);
      await writeFile(join(contextRoot, "trusted.txt"), "trusted");
      const staged = await stagePersistedChatContextDeletion(cwdPath, "delete-lock", taskId, new Date(), cleanupRoot);
      await staged?.defer?.();

      await deleteClient.query("BEGIN");
      deleteTransactionOpen = true;
      await deleteClient.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [taskId]);

      let signalTaskLockQuery!: () => void;
      const taskLockQueryStarted = new Promise<void>((resolve) => {
        signalTaskLockQuery = resolve;
      });
      let recoverySettled = false;
      const recoveryPool = wrapTaskLockSignal(pool, signalTaskLockQuery);
      const recovery = ensureTaskChatContextInitialized(
        recoveryPool,
        { taskId, projectId, slug: "delete-lock", cwdPath },
        { chatContextDeleteQueueRoot: cleanupRoot },
      ).finally(() => {
        recoverySettled = true;
      });

      await taskLockQueryStarted;
      expect(recoverySettled).toBe(false);
      await deleteClient.query("ROLLBACK");
      deleteTransactionOpen = false;

      expect(await recovery).toBe(contextRoot);
      expect(await readFile(join(contextRoot, "trusted.txt"), "utf8")).toBe("trusted");
    } finally {
      if (deleteTransactionOpen) await deleteClient.query("ROLLBACK");
      deleteClient.release();
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

async function withConcurrentConnections<T>(
  pool: PgPool,
  run: (connections: [PgPool, PgPool]) => Promise<T>,
): Promise<T> {
  const firstClient = await pool.connect();
  const secondClient = await pool.connect();
  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wrap = (client: PgClient): PgPool =>
    ({
      async query(...args: Parameters<PgClient["query"]>) {
        if (typeof args[0] === "string" && args[0].includes("INSERT INTO task_chat_contexts")) {
          arrivals++;
          if (arrivals === 2) release();
          await barrier;
        }
        return client.query(...args);
      },
    }) as unknown as PgPool;

  try {
    return await run([wrap(firstClient), wrap(secondClient)]);
  } finally {
    firstClient.release();
    secondClient.release();
  }
}

function wrapTaskLockSignal(pool: PgPool, signalTaskLockQuery: () => void): PgPool {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        async query(...args: Parameters<PgClient["query"]>) {
          if (typeof args[0] === "string" && args[0].includes("FROM tasks") && args[0].includes("FOR UPDATE")) {
            signalTaskLockQuery();
          }
          return client.query(...args);
        },
        release() {
          client.release();
        },
      };
    },
  } as unknown as PgPool;
}
