import { describe, expect, test } from "bun:test";
import type { PushTerminalTransition } from "@/agent/session-finalize.ts";
import type { PgPool } from "@/db/pool.ts";
import { createCrashTerminalTransitionHandler } from "../agent-crash-terminal-transition.ts";

function transition(): Extract<PushTerminalTransition, { flipped: true }> {
  return {
    flipped: true,
    taskId: "task-a",
    sessionId: "session-a",
    outcome: "failed",
    sequence: 1n,
    transitionKey: "transition-a",
    settlementActivityAt: new Date("2026-08-19T12:00:00.000Z"),
  };
}

/**
 * Open executions of one session. The SELECT keeps returning them, as a racing
 * second hook would read them, so only the guarded write can stop a second
 * completion. `failWrite` makes the database refuse a write touching the last id.
 */
function executionPool(ids: string[], opts: { failWrite?: boolean } = {}) {
  const finished = new Set<string>();
  const state = { writes: [] as string[][], mutations: 0, order: [] as string[] };
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.trimStart().startsWith("SELECT")) {
        expect(sql).toContain("execution.finished_at IS NULL");
        expect(params[0]).toBe("session-a");
        return { rows: ids.map((id) => ({ execution_id: id, id: null })), rowCount: ids.length };
      }
      expect(sql).toContain("finished_at IS NULL");
      const targets = Array.isArray(params[0]) ? (params[0] as string[]) : [params[0] as string];
      state.writes.push(targets);
      // The database refuses any statement that touches the last execution; a
      // statement that carries every id therefore fails whole.
      if (opts.failWrite && targets.includes(ids[ids.length - 1] ?? "")) throw new Error("write refused");
      let mutated = 0;
      for (const id of targets) {
        if (finished.has(id)) continue;
        finished.add(id);
        mutated += 1;
      }
      state.mutations += mutated;
      state.order.push("accounted");
      return { rows: [], rowCount: mutated };
    },
  } as unknown as PgPool;
  return { pool, state, finished };
}

describe("crash terminal transition handler", () => {
  test("finishes a linked scheduled execution before entering push policy", async () => {
    const { pool, state, finished } = executionPool(["execution-a"]);
    const handle = createCrashTerminalTransitionHandler({
      pool,
      notifyTaskSettled: () => {
        expect(finished.has("execution-a")).toBe(true);
        state.order.push("policy");
      },
    });

    await handle(transition());
    expect(state.order).toEqual(["accounted", "policy"]);
    expect(state.mutations).toBe(1);
  });

  test("a repeated hook cannot complete an already-finished execution twice", async () => {
    const { pool, state } = executionPool(["execution-a"]);
    const handle = createCrashTerminalTransitionHandler({ pool, notifyTaskSettled: () => undefined });
    await handle(transition());
    await handle(transition());
    expect(state.mutations).toBe(1);
  });

  test("open executions of one session finish in a single write, so a refused write strands none of them", async () => {
    const { pool, state, finished } = executionPool(["execution-a", "execution-b"], { failWrite: true });
    let notified = false;
    const handle = createCrashTerminalTransitionHandler({
      pool,
      notifyTaskSettled: () => {
        notified = true;
      },
    });

    await expect(handle(transition())).rejects.toThrow("write refused");
    expect(state.writes).toEqual([["execution-a", "execution-b"]]);
    expect([...finished]).toEqual([]);
    expect(notified).toBe(false);
  });
});
