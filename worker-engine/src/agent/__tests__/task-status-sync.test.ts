/**
 * Pure mapping: v2 agent-session lifecycle status → persisted task.status.
 *
 * The v2 chat loop never wrote `tasks.status`, so a finished generation
 * (`agent_sessions.status = 'idle'`) left the task stuck at `draft`
 * (prod-e2e 2026-05-26, P1-6). This locks the mapping so the persisted
 * column is an honest mirror of the session lifecycle.
 */

import { describe, expect, test } from "bun:test";
import type { TaskStatus } from "@/api/task-db.ts";
import type { AgentSessionStatus } from "@/shared/types/events.ts";
import { agentSessionStatusToTaskStatus } from "../task-status-sync.ts";

describe("agentSessionStatusToTaskStatus", () => {
  test("queued session → running task (waiting in the worker queue, still in progress)", () => {
    expect(agentSessionStatusToTaskStatus("queued")).toBe("running");
  });

  test("running session → running task", () => {
    expect(agentSessionStatusToTaskStatus("running")).toBe("running");
  });

  test("compacting session → running task (claim is active, not terminal)", () => {
    expect(agentSessionStatusToTaskStatus("compacting")).toBe("running");
  });

  test("awaiting_user session → running task (still in progress)", () => {
    expect(agentSessionStatusToTaskStatus("awaiting_user")).toBe("running");
  });

  test("idle session (turn finished) → completed task", () => {
    expect(agentSessionStatusToTaskStatus("idle")).toBe("completed");
  });

  test("error session → failed task", () => {
    expect(agentSessionStatusToTaskStatus("error")).toBe("failed");
  });

  test("interrupted session → review task: a Stop keeps the task in Active, only idle is Done", () => {
    expect(agentSessionStatusToTaskStatus("interrupted")).toBe("review");
    expect(agentSessionStatusToTaskStatus("idle")).toBe("completed");
  });

  test("archived session → null (superseded; do not touch the task)", () => {
    expect(agentSessionStatusToTaskStatus("archived")).toBeNull();
  });

  test("every AgentSessionStatus is handled (no silent undefined)", () => {
    const all: AgentSessionStatus[] = [
      "idle",
      "queued",
      "running",
      "compacting",
      "awaiting_user",
      "interrupted",
      "error",
      "archived",
    ];
    for (const status of all) {
      const mapped = agentSessionStatusToTaskStatus(status);
      // Either a valid TaskStatus or an explicit null — never undefined.
      expect(mapped === null || typeof mapped === "string").toBe(true);
    }
  });

  test("only ever emits valid TaskStatus values", () => {
    const valid: ReadonlySet<TaskStatus> = new Set(["draft", "running", "review", "completed", "failed"]);
    const all: AgentSessionStatus[] = [
      "idle",
      "queued",
      "running",
      "compacting",
      "awaiting_user",
      "interrupted",
      "error",
      "archived",
    ];
    for (const status of all) {
      const mapped = agentSessionStatusToTaskStatus(status);
      if (mapped !== null) expect(valid.has(mapped)).toBe(true);
    }
  });
});
