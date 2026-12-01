import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  drainLegacyDomainFollowUp,
  isLegacyDomainFollowUpTurn,
  LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER,
} from "../legacy-follow-up-drain.ts";

const INPUT = {
  sessionId: "00000000-0000-4000-8000-0000000000a1",
  taskId: "00000000-0000-4000-8000-0000000000a2",
  turnId: "00000000-0000-4000-8000-0000000000a3",
};

interface FakeDbState {
  taskRows?: number;
  sessionStatus?: string | null;
  drainRow?: { seq: number; drained: boolean } | null;
  newerUserTurns?: number;
}

function fakeClient(state: FakeDbState) {
  const statements: string[] = [];
  const fullStatements: string[] = [];
  const params: unknown[][] = [];
  let released = false;
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      statements.push(sql.trim().split(/\s+/).slice(0, 4).join(" "));
      fullStatements.push(sql);
      params.push(values);
      if (sql.includes("FROM tasks WHERE id")) {
        return { rows: [], rowCount: state.taskRows ?? 1 };
      }
      if (sql.includes("FROM agent_sessions WHERE id")) {
        const status = state.sessionStatus === undefined ? "running" : state.sessionStatus;
        return status === null ? { rows: [], rowCount: 0 } : { rows: [{ status }], rowCount: 1 };
      }
      if (sql.includes("FROM agent_messages m")) {
        const row = state.drainRow === undefined ? { seq: 7, drained: false } : state.drainRow;
        return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.includes("AND seq > $3")) {
        return { rows: [], rowCount: state.newerUserTurns ?? 0 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => {
      released = true;
    },
  };
  const pool = { connect: async () => client } as unknown as PgPool;
  return { pool, statements, fullStatements, params, wasReleased: () => released };
}

const wrote = (statements: string[]) => statements.filter((s) => s.startsWith("UPDATE"));

describe("isLegacyDomainFollowUpTurn", () => {
  test("routes a server-authored continuation away from a real turn", () => {
    expect(isLegacyDomainFollowUpTurn({ serverPrompt: "repair the deck" })).toBe(true);
    expect(isLegacyDomainFollowUpTurn({ serverFollowUp: { kind: "presentation_repair", attempt: 1 } })).toBe(true);
  });

  test("leaves an ordinary user turn alone", () => {
    expect(isLegacyDomainFollowUpTurn({})).toBe(false);
  });
});

describe("legacy domain follow-up drain", () => {
  test("closes the session and its task, and marks the row so a redelivery is inert", async () => {
    const db = fakeClient({});

    await expect(drainLegacyDomainFollowUp(db.pool, INPUT)).resolves.toBe("settled");

    expect(wrote(db.statements)).toEqual([
      "UPDATE agent_messages SET content",
      "UPDATE agent_sessions SET status",
      "UPDATE tasks SET status",
    ]);
    expect(db.statements.at(-1)).toBe("COMMIT");
    expect(db.wasReleased()).toBe(true);
  });

  test("locks the task before the session, the order a live settlement takes", async () => {
    const db = fakeClient({});

    await drainLegacyDomainFollowUp(db.pool, INPUT);

    const taskLock = db.fullStatements.findIndex((s) => s.includes("FROM tasks"));
    const sessionLock = db.fullStatements.findIndex((s) => s.includes("FROM agent_sessions"));
    expect(taskLock).toBeGreaterThan(-1);
    expect(sessionLock).toBeGreaterThan(taskLock);
  });

  test("changes nothing when no durable repair row authorizes it", async () => {
    const db = fakeClient({ drainRow: null });

    await expect(drainLegacyDomainFollowUp(db.pool, INPUT)).resolves.toBe("not_drainable");
    expect(wrote(db.statements)).toEqual([]);
  });

  test("changes nothing when the user has spoken since", async () => {
    const db = fakeClient({ newerUserTurns: 1 });

    await expect(drainLegacyDomainFollowUp(db.pool, INPUT)).resolves.toBe("not_drainable");
    expect(wrote(db.statements)).toEqual([]);
  });

  test("changes nothing when the session already reached its own outcome", async () => {
    for (const status of ["archived", "error", "interrupted", "awaiting_user", "compacting"]) {
      const db = fakeClient({ sessionStatus: status });
      await expect(drainLegacyDomainFollowUp(db.pool, INPUT)).resolves.toBe("not_drainable");
      expect(wrote(db.statements)).toEqual([]);
    }
  });

  test("changes nothing when the session or task is gone", async () => {
    const missingTask = fakeClient({ taskRows: 0 });
    await expect(drainLegacyDomainFollowUp(missingTask.pool, INPUT)).resolves.toBe("not_drainable");
    expect(wrote(missingTask.statements)).toEqual([]);

    const missingSession = fakeClient({ sessionStatus: null });
    await expect(drainLegacyDomainFollowUp(missingSession.pool, INPUT)).resolves.toBe("not_drainable");
    expect(wrote(missingSession.statements)).toEqual([]);
  });

  test("a second delivery of an already-drained row settles nothing again", async () => {
    const db = fakeClient({ drainRow: { seq: 7, drained: true } });

    await expect(drainLegacyDomainFollowUp(db.pool, INPUT)).resolves.toBe("already_drained");
    expect(wrote(db.statements)).toEqual([]);
  });

  test("matches only the exact server-repair discriminator and an accepted parent turn", async () => {
    const db = fakeClient({});

    await drainLegacyDomainFollowUp(db.pool, INPUT);

    const rowQueryIndex = db.fullStatements.findIndex((s) => s.includes("FROM agent_messages m"));
    expect(db.params[rowQueryIndex]).toEqual([
      INPUT.turnId,
      INPUT.sessionId,
      "sandbox_server_follow_up",
      ["presentation_repair", "image_outcome_repair", "landing_quality_repair"],
      ["message", "agent_answer"],
      "drained_by",
      LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER,
    ]);
  });

  test("releases the connection and rolls back when the transaction fails", async () => {
    let released = false;
    const rolledBack: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql === "ROLLBACK") {
            rolledBack.push(sql);
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("FROM tasks")) throw new Error("connection terminated");
          return { rows: [], rowCount: 1 };
        },
        release: () => {
          released = true;
        },
      }),
    } as unknown as PgPool;

    await expect(drainLegacyDomainFollowUp(pool, INPUT)).rejects.toThrow("connection terminated");
    expect(rolledBack).toEqual(["ROLLBACK"]);
    expect(released).toBe(true);
  });
});
