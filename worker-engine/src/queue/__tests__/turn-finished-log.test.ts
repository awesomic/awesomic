import { describe, expect, test } from "bun:test";
import type { Logger } from "@/shared/logger.ts";
import { logTurnFinished, type TurnFinishedInput } from "../turn-finished-log.ts";

type Line = { level: string; msg: string; extra: Record<string, unknown> };

function captureLogger(): { log: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const at =
    (level: string) =>
    (msg: string, extra?: Record<string, unknown>): void => {
      lines.push({ level, msg, extra: extra ?? {} });
    };
  const log = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  } as unknown as Logger;
  return { log, lines };
}

const TURN_FINISHED_FIELDS = [
  "event",
  "task_id",
  "session_id",
  "user_id",
  "team_id",
  "provider",
  "model",
  "status",
  "error_category",
  "duration_ms",
  "cost_usd",
].sort();

function input(overrides: Partial<TurnFinishedInput> = {}): TurnFinishedInput {
  return {
    ids: { taskId: "task-1", sessionId: "session-1", userId: "user-1", teamId: "team-1" },
    route: { provider: "claude", model: "claude-opus-5-5", status: "idle" },
    durationMs: 1234.4,
    costUsd: 0.25,
    outcome: { failed: false, streamErr: null, doneErr: null, postTurnErr: null, failureMessage: null },
    receipt: null,
    ...overrides,
  };
}

describe("logTurnFinished", () => {
  test("a successful turn writes one turn.finished line with its fields and no failure line", () => {
    const { log, lines } = captureLogger();
    logTurnFinished(log, input());
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("info");
    expect(lines[0]?.extra).toEqual({
      event: "turn.finished",
      task_id: "task-1",
      session_id: "session-1",
      user_id: "user-1",
      team_id: "team-1",
      provider: "claude",
      model: "claude-opus-5-5",
      status: "idle",
      duration_ms: 1234,
      cost_usd: 0.25,
    });
  });

  test("a failed turn keeps the agent-turn failed line and adds error_category to turn.finished", () => {
    const { log, lines } = captureLogger();
    logTurnFinished(
      log,
      input({
        route: { provider: "codex", model: null, status: "error" },
        costUsd: undefined,
        outcome: {
          failed: true,
          streamErr: new Error("provider exploded"),
          doneErr: null,
          postTurnErr: null,
          failureMessage: "provider exploded",
        },
      }),
    );
    expect(lines.map((l) => [l.level, l.msg])).toEqual([
      ["error", "agent-turn failed"],
      ["info", "turn finished"],
    ]);
    expect(lines[0]?.extra).toMatchObject({
      event: "agent_turn_failure",
      session_id: "session-1",
      task_id: "task-1",
      error_category: "other",
      stream_err: "Error: provider exploded",
      done_err: null,
      post_turn_err: null,
      settlement_stage: null,
    });
    const finished = lines[1]?.extra ?? {};
    expect(finished.error_category).toBe("other");
    expect(finished.status).toBe("error");
    expect("cost_usd" in finished).toBe(false);
  });

  test("turn.finished carries only its named fields", () => {
    const { log, lines } = captureLogger();
    logTurnFinished(
      log,
      input({
        outcome: { failed: true, streamErr: new Error("x"), doneErr: null, postTurnErr: null, failureMessage: "x" },
      }),
    );
    const finished = lines.find((l) => l.extra.event === "turn.finished");
    expect(Object.keys(finished?.extra ?? {}).sort()).toEqual(TURN_FINISHED_FIELDS);
  });
});
