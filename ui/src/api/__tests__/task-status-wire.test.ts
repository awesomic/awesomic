import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import { TaskListSchema, TaskSchema } from "../schemas";

/**
 * `on_hold` over the wire, on the app side. The picklist in `schemas.ts` and the list allowlist
 * in `worker-engine/src/api/routes/tasks.ts` are two independent allowlists: if `on_hold` ever
 * left this one, the app would reject every task the server legitimately parked and say nothing,
 * because no other test covers parsing it.
 */
const now = "2026-10-07T10:00:00.000Z";

function taskPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    title: "Parked task",
    brief: "Hold this one",
    status: "on_hold",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("on_hold over the wire", () => {
  test("a task the server parked parses", () => {
    const parsed = v.safeParse(TaskSchema, taskPayload());
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.output.status).toBe("on_hold");
  });

  test("a task list of parked tasks parses", () => {
    const parsed = v.safeParse(TaskListSchema, { tasks: [taskPayload()] });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.output.tasks[0]?.status).toBe("on_hold");
  });

  test("a status the server cannot store is still refused", () => {
    expect(v.safeParse(TaskSchema, taskPayload({ status: "archived" })).success).toBe(false);
  });

  test("every other stored status still parses", () => {
    for (const status of [
      "draft",
      "running",
      "review",
      "awaiting_direction",
      "waiting_selection",
      "completed",
      "failed",
    ]) {
      expect(v.safeParse(TaskSchema, taskPayload({ status })).success).toBe(true);
    }
  });
});
