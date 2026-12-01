import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload, AgentSessionStatus } from "../../api/agent-session";
import {
  backgroundWorkStoppedNote,
  deriveReportedBackgroundWork,
  formatReportedBackgroundWorkAge,
} from "../reported-background-work";

const BASE_TIME = Date.parse("2026-10-10T10:00:00.000Z");

function envelope(
  seq: number,
  content: AgentEventPayload,
  createdAt = new Date(BASE_TIME + seq * 1_000).toISOString(),
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt,
  };
}

function background(seq: number, subagentId: string, kind: "started" | "completed" | "errored") {
  return envelope(seq, { type: "sub_agent", kind, subagentId, agentName: `Build ${subagentId}` });
}

function lifecycle(seq: number, status: AgentSessionStatus, failureStreak?: "reset" | "continued") {
  return envelope(seq, { type: "lifecycle", status, ...(failureStreak ? { failureStreak } : {}) });
}

function question(seq: number) {
  return envelope(seq, {
    type: "agent_question",
    questionId: `question-${seq}`,
    header: "Pick one",
    question: "Which layout?",
    options: [],
    multiSelect: false,
    allowFreeText: true,
    status: "pending",
  });
}

describe("deriveReportedBackgroundWork", () => {
  test("dedupes replayed starts by subagent id and keeps the durable start time", () => {
    const first = background(2, "task-a", "started");
    const replay = { ...first, id: "env-2-replay", seq: 3 };

    expect(deriveReportedBackgroundWork([lifecycle(1, "running"), first, replay], "running").activeTasks).toEqual([
      {
        subagentId: "task-a",
        description: "Build task-a",
        startedAt: first.createdAt,
        startedAtMs: Date.parse(first.createdAt),
        envelope: first,
      },
    ]);
  });

  test("does not resurrect a task when completion arrives before its start", () => {
    expect(
      deriveReportedBackgroundWork(
        [lifecycle(1, "running"), background(2, "task-a", "completed"), background(3, "task-a", "started")],
        "running",
      ).activeTasks,
    ).toEqual([]);
  });

  test("keeps a missing-terminal task active without imposing an elapsed-time ceiling", () => {
    const started = background(2, "task-a", "started");
    const projection = deriveReportedBackgroundWork([lifecycle(1, "running"), started], "running");

    expect(projection.activeTasks).toHaveLength(1);
    expect(
      formatReportedBackgroundWorkAge(started.createdAt, Date.parse(started.createdAt) + 72 * 60 * 60 * 1_000),
    ).toBe("3d");
  });

  test("derives age from durable createdAt so reload does not reset it", () => {
    const durableCreatedAt = "2026-10-10T09:48:00.000Z";
    expect(formatReportedBackgroundWorkAge(durableCreatedAt, BASE_TIME)).toBe("12m");
    expect(formatReportedBackgroundWorkAge("2026-10-10T09:59:30.000Z", BASE_TIME)).toBe("just started");
  });

  // A Stop (`interrupted`) or a failure (`error`) ends the provider run as surely
  // as a finished turn does; the tasks still open then died with it.
  const TURN_ENDS = ["idle", "awaiting_user", "interrupted", "error"] satisfies AgentSessionStatus[];

  test.each(TURN_ENDS)("clears active rows and records cleanup with its count at terminal %s", (status) => {
    const terminal = lifecycle(4, status, "reset");
    const projection = deriveReportedBackgroundWork(
      [lifecycle(1, "running"), background(2, "task-a", "started"), background(3, "task-b", "started"), terminal],
      status,
    );

    expect(projection.activeTasks).toEqual([]);
    expect(projection.stoppedAtTurnEnd).toEqual({ envelope: terminal, stoppedCount: 2 });
  });

  test.each(TURN_ENDS)("records no cleanup at terminal %s when no background work was open", (status) => {
    const projection = deriveReportedBackgroundWork(
      [
        lifecycle(1, "running"),
        background(2, "task-a", "started"),
        background(3, "task-a", "completed"),
        lifecycle(4, status, "reset"),
      ],
      status,
    );
    expect(projection.stoppedAtTurnEnd).toBeNull();
    expect(
      deriveReportedBackgroundWork([lifecycle(1, "running"), lifecycle(2, status)], status).stoppedAtTurnEnd,
    ).toBeNull();
  });

  test.each([
    ["idle", undefined, "2 background tasks were stopped when this turn ended. Ask the agent to start them again."],
    [
      "awaiting_user",
      undefined,
      "2 background tasks were stopped when this turn ended. Ask the agent to start them again.",
    ],
    [
      "interrupted",
      undefined,
      "2 background tasks were stopped along with this turn. If you still need them, ask the agent to start them again.",
    ],
    ["error", undefined, "2 background tasks were stopped when this turn failed. Ask the agent to start them again."],
    // Studio usually queues its own continuation after a restart, but the row cannot tell whether it did
    // (a scheduled run, a second restart, or an exhausted balance is not continued): the note promises
    // nothing and asks only if Studio does not continue, so a message never pre-empts a real continuation.
    [
      "interrupted",
      "worker_restart",
      "2 background tasks were stopped when Studio restarted. If Studio does not continue the request on its own, ask the agent to start them again.",
    ],
    [
      "interrupted",
      "project_vm_session_limit",
      "2 background tasks were stopped when the project computer restarted. If Studio does not continue the request on its own, ask the agent to start them again.",
    ],
    [
      "interrupted",
      "unknown",
      "2 background tasks were stopped when Studio interrupted this turn. If Studio does not continue the request on its own, ask the agent to start them again.",
    ],
  ] as const)("the note for a turn that ended %s (%s) names the cause and the one thing to do", (status, interruptReason, note) => {
    const terminal = envelope(4, { type: "lifecycle", status, ...(interruptReason ? { interruptReason } : {}) });
    const projection = deriveReportedBackgroundWork(
      [lifecycle(1, "running"), background(2, "task-a", "started"), background(3, "task-b", "started"), terminal],
      status,
    );
    if (!projection.stoppedAtTurnEnd) throw new Error("expected a cleanup note");
    expect(backgroundWorkStoppedNote(projection.stoppedAtTurnEnd)).toBe(note);
  });

  test("the note counts one task in the singular", () => {
    const terminal = lifecycle(3, "interrupted");
    expect(backgroundWorkStoppedNote({ envelope: terminal, stoppedCount: 1 })).toBe(
      "1 background task was stopped along with this turn. If you still need it, ask the agent to start it again.",
    );
  });

  test("a Stop while a question waits skips the waiting row and still records the cleanup", () => {
    const stop = lifecycle(5, "interrupted");
    const projection = deriveReportedBackgroundWork(
      [lifecycle(1, "running"), background(2, "task-a", "started"), question(3), lifecycle(4, "awaiting_user"), stop],
      "interrupted",
    );
    expect(projection.stoppedAtTurnEnd).toEqual({ envelope: stop, stoppedCount: 1 });
  });

  test("does not show a cleanup notice when every task completed", () => {
    expect(
      deriveReportedBackgroundWork(
        [
          lifecycle(1, "running"),
          background(2, "task-a", "started"),
          background(3, "task-a", "completed"),
          lifecycle(4, "awaiting_user", "reset"),
        ],
        "awaiting_user",
      ).stoppedAtTurnEnd,
    ).toBeNull();
  });

  test("hides rows while a question waits and shows no cleanup notice until the turn ends", () => {
    const started = background(2, "task-a", "started");
    const asked = [lifecycle(1, "running"), started, question(3), lifecycle(4, "awaiting_user")];
    const projection = deriveReportedBackgroundWork(asked, "awaiting_user");
    expect(projection.activeTasks).toEqual([]);
    expect(projection.stoppedAtTurnEnd).toBeNull();
    expect(deriveReportedBackgroundWork([...asked, lifecycle(5, "running")], "running").activeTasks).toHaveLength(1);
  });

  test("shows the notice when a question ends the turn, with or without a failure streak marker", () => {
    const started = background(2, "task-a", "started");
    for (const terminal of [lifecycle(5, "awaiting_user"), lifecycle(5, "awaiting_user", "reset")]) {
      const projection = deriveReportedBackgroundWork(
        [lifecycle(1, "running"), started, question(3), lifecycle(4, "awaiting_user"), terminal],
        "awaiting_user",
      );
      expect(projection.activeTasks).toEqual([]);
      expect(projection.stoppedAtTurnEnd).toEqual({ envelope: terminal, stoppedCount: 1 });
    }
  });

  test("shows the notice for an older chat whose turn ended idle without a failure streak marker", () => {
    const terminal = lifecycle(3, "idle");
    const projection = deriveReportedBackgroundWork(
      [lifecycle(1, "running"), background(2, "task-a", "started"), terminal],
      "idle",
    );
    expect(projection.activeTasks).toEqual([]);
    expect(projection.stoppedAtTurnEnd).toEqual({ envelope: terminal, stoppedCount: 1 });
  });
});
