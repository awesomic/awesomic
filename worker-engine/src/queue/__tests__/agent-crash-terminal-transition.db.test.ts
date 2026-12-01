import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { routeRefusalMessage } from "@/agent/model-capabilities/refusal-copy.ts";
import type { PushTerminalTransition } from "@/agent/session-finalize.ts";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";
import { createCrashTerminalTransitionHandler } from "../agent-crash-terminal-transition.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

const CRASH_TEXT = "Agent session ended during crash recovery";
const REFUSAL = routeRefusalMessage("model_unavailable");

interface Chat {
  sessionId: string;
  taskId: string;
  scheduleId: string;
  nextSeq: number;
}

async function seedChat(client: PgClient): Promise<Chat> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const scheduleId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'crash history', $2)`, [
    teamId,
    `crash-history-${teamId}`,
  ]);
  await client.query(
    `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'crash history', $3)`,
    [userId, `crash-history-${userId}@test.local`, teamId],
  );
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'crash history')`, [
    taskId,
    teamId,
    userId,
  ]);
  await client.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', '/tmp/crash-history', 'error')`,
    [sessionId, taskId],
  );
  await client.query(
    `INSERT INTO scheduled_runs (id, team_id, created_by, title, prompt, recurrence)
     VALUES ($1, $2, $3, 'Digest', 'Send it', '{"kind":"once","at":"2026-11-16T09:00:00Z"}'::jsonb)`,
    [scheduleId, teamId, userId],
  );
  return { sessionId, taskId, scheduleId, nextSeq: 1 };
}

async function addMessage(
  client: PgClient,
  chat: Chat,
  row: { role: "user" | "system"; type: "message" | "agent_answer" | "error"; content: Record<string, unknown> },
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [id, chat.sessionId, chat.nextSeq++, row.role, row.type, JSON.stringify(row.content)],
  );
  return id;
}

const userTurn = (client: PgClient, chat: Chat, text: string) =>
  addMessage(client, chat, { role: "user", type: "message", content: { type: "message", role: "user", text } });

const errorRow = (client: PgClient, chat: Chat, content: Record<string, unknown>) =>
  addMessage(client, chat, {
    role: "system",
    type: "error",
    content: { type: "error", recoverable: true, ...content },
  });

async function addExecution(
  client: PgClient,
  chat: Chat,
  turnId: string,
  opts: { scheduledFor?: string; error?: string } = {},
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO scheduled_run_executions
       (scheduled_run_id, scheduled_for, task_id, message_id, agent_session_id, status, started_at, error)
     VALUES ($1, $2, $3, $4, $5, 'enqueued', now(), $6)
     RETURNING id`,
    [
      chat.scheduleId,
      opts.scheduledFor ?? "2026-11-16T09:00:00Z",
      chat.taskId,
      turnId,
      chat.sessionId,
      opts.error ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("execution fixture was not inserted");
  return id;
}

async function settleCrash(client: PgClient, chat: Chat): Promise<void> {
  const transition: Extract<PushTerminalTransition, { flipped: true }> = {
    flipped: true,
    taskId: chat.taskId,
    sessionId: chat.sessionId,
    outcome: "failed",
    sequence: 1n,
    transitionKey: `transition-${chat.sessionId}`,
    settlementActivityAt: new Date("2026-11-16T09:01:00.000Z"),
  };
  await createCrashTerminalTransitionHandler({
    pool: client as unknown as PgPool,
    notifyTaskSettled: () => undefined,
  })(transition);
}

async function execution(client: PgClient, id: string) {
  const { rows } = await client.query<{ status: string; error: string | null; finished: boolean }>(
    `SELECT status, error, finished_at IS NOT NULL AS finished FROM scheduled_run_executions WHERE id = $1`,
    [id],
  );
  return rows[0];
}

describeDb("crash terminal transition writes the run's own failure reason to schedule history", () => {
  test("an error recorded in this execution's turn becomes the execution error", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await errorRow(client, chat, { message: REFUSAL, cause_code: "route_refused_before_provider" });
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect(await execution(client, id)).toEqual({ status: "failed", error: REFUSAL, finished: true });
    });
  });

  test("a turn that recorded no error keeps the fixed crash text", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect(await execution(client, id)).toEqual({ status: "failed", error: CRASH_TEXT, finished: true });
    });
  });

  test("an error from an earlier or a later turn of the same chat never reaches this run's history", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      await userTurn(client, chat, "Yesterday's message");
      await errorRow(client, chat, { message: REFUSAL, cause_code: "route_refused_before_provider" });
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await userTurn(client, chat, "A follow-up the person typed");
      await errorRow(client, chat, { message: REFUSAL, cause_code: "route_refused_before_provider" });
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect(await execution(client, id)).toEqual({ status: "failed", error: CRASH_TEXT, finished: true });
    });
  });

  test("an execution that already carries an error keeps it", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await errorRow(client, chat, { message: REFUSAL, cause_code: "route_refused_before_provider" });
      const id = await addExecution(client, chat, turn, { error: "Recorded by the fire itself" });

      await settleCrash(client, chat);

      expect(await execution(client, id)).toEqual({
        status: "failed",
        error: "Recorded by the fire itself",
        finished: true,
      });
    });
  });

  test("the history reads the chat's public copy, never internal error text", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await errorRow(client, chat, { message: "sandbox exec failed at 10.0.0.4:443 (step: drive-mount)" });
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect((await execution(client, id))?.error).toBe("The agent turn failed. Please retry.");
    });
  });

  test("an error the turn carried on past is not the run's failure reason", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await errorRow(client, chat, { message: "Compaction expired", turnContinued: true });
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect((await execution(client, id))?.error).toBe(CRASH_TEXT);
    });
  });

  test("two open executions of one chat each read their own turn", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const olderTurn = await userTurn(client, chat, "Older scheduled prompt");
      const newerTurn = await userTurn(client, chat, "Newer scheduled prompt");
      await errorRow(client, chat, { message: REFUSAL, cause_code: "route_refused_before_provider" });
      const older = await addExecution(client, chat, olderTurn, { scheduledFor: "2026-11-15T09:00:00Z" });
      const newer = await addExecution(client, chat, newerTurn);

      await settleCrash(client, chat);

      expect((await execution(client, older))?.error).toBe(CRASH_TEXT);
      expect((await execution(client, newer))?.error).toBe(REFUSAL);
    });
  });

  test("an answer to the run's own question stays inside its turn", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await addMessage(client, chat, {
        role: "user",
        type: "agent_answer",
        content: { type: "agent_answer", answer: "Yes" },
      });
      await errorRow(client, chat, { message: REFUSAL, cause_code: "route_refused_before_provider" });
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect((await execution(client, id))?.error).toBe(REFUSAL);
    });
  });

  test("a provider's own error with no Studio cause reads verbatim, as in the chat", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const turn = await userTurn(client, chat, "Scheduled prompt");
      await errorRow(client, chat, {
        message: "Your organization has reached its monthly usage cap.",
        provider: "claude",
      });
      const id = await addExecution(client, chat, turn);

      await settleCrash(client, chat);

      expect((await execution(client, id))?.error).toBe("Your organization has reached its monthly usage cap.");
    });
  });
});
