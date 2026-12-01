import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { RunAgentTurnInput, RunAgentTurnResult } from "@/agent/loop.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { executeAgentTurn } from "../agent-turn-execution.ts";

const DB_REACHABLE = await isDbReachable();

async function createFixture() {
  const pool = await getTestPool();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query("INSERT INTO tasks (id, title, status) VALUES ($1, 'persist before publish', 'running')", [taskId]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', '/tmp/persist-before-publish-db', 'running')`,
    [sessionId, taskId],
  );
  return { pool, sessionId, cleanup: () => pool.query("DELETE FROM tasks WHERE id = $1", [taskId]) };
}

function toolUse(sessionId: string, seq: number, id: string): AgentEventEnvelope {
  return {
    id,
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "tool_use",
    content: { type: "tool_use", toolName: "Read", toolUseId: `call-${seq}`, input: {} },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function completedTurn(events: AsyncGenerator<AgentEventEnvelope, void, void>): RunAgentTurnResult {
  return {
    events,
    done: Promise.resolve({
      providerSessionId: null,
      sdkSessionId: null,
      error: null,
      usage: null,
      budgetPaused: false,
      settlement: {} as never,
      touchedFiles: [],
      turnContextTokens: null,
    }),
  };
}

describe.skipIf(!DB_REACHABLE)("turn events reach the chat only once PostgreSQL stored them", () => {
  test("a row PostgreSQL rejects is never shown, and every row shown survives a reload", async () => {
    const f = await createFixture();
    try {
      const store = createAgentSessionStore(f.pool);
      const firstId = randomUUID();
      // The second row reuses the first row's id: PostgreSQL refuses it on the
      // primary key after the envelope was built, the way any constraint would.
      const events = async function* () {
        yield toolUse(f.sessionId, 1, firstId);
        yield toolUse(f.sessionId, 2, firstId);
      };
      const published: AgentEventEnvelope[] = [];
      const result = await executeAgentTurn({
        sessionId: f.sessionId,
        provider: "claude",
        initialSdkSessionId: null,
        staleProviderSessionId: null,
        buildTurnInput: () => ({}) as RunAgentTurnInput,
        store,
        bus: { publish: (env) => published.push(env) },
        providerAuthSelection: null,
        log: { warn: () => undefined },
        observeEvent: () => undefined,
        onVideoFailure: () => undefined,
        onMediaUsage: () => undefined,
        onConnectorCall: () => undefined,
        onGeneratedVideo: () => undefined,
        run: () => completedTurn(events()),
        signal: new AbortController().signal,
      });

      expect(result.streamErr).toBeInstanceOf(Error);
      expect(published.map((env) => env.seq)).toEqual([1]);
      const reloaded = await store.loadMessages(f.sessionId);
      expect(reloaded.map((env) => env.seq)).toEqual(published.map((env) => env.seq));
    } finally {
      await f.cleanup();
    }
  });
});
