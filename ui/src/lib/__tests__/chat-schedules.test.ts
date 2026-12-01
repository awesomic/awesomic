import { describe, expect, test } from "bun:test";
import type { Schedule, ScheduleExecution } from "../../api/scheduled-runs";
import {
  CHAT_EXECUTION_LIMIT,
  mergeChatExecutions,
  NO_CHAT_EXECUTIONS,
  NO_CHAT_SCHEDULES,
  schedulesForChat,
} from "../chat-schedules";

const schedule = (id: string, taskId: string | null, status: Schedule["status"] = "active"): Schedule =>
  ({ id, taskId, status }) as Schedule;
const execution = (id: string, scheduledFor: string): ScheduleExecution => ({ id, scheduledFor }) as ScheduleExecution;

describe("schedulesForChat", () => {
  const all = [
    schedule("a", "chat-1"),
    schedule("b", "chat-2"),
    schedule("c", null),
    schedule("d", "chat-1", "paused"),
    schedule("e", "chat-1", "archived"),
  ];

  test("keeps the chat's own schedules, paused ones included, and drops archived and other chats'", () => {
    expect(schedulesForChat(all, "chat-1").map((s) => s.id)).toEqual(["a", "d"]);
  });

  test("a schedule that has not run yet belongs to no chat", () => {
    expect(schedulesForChat(all, "chat-3")).toEqual([]);
  });

  test("returns the same empty reference for no match and for no chat, so selectors do not loop", () => {
    expect(schedulesForChat(all, "chat-3")).toBe(NO_CHAT_SCHEDULES);
    expect(schedulesForChat(all, null)).toBe(NO_CHAT_SCHEDULES);
  });
});

describe("mergeChatExecutions", () => {
  test("merges the batches newest first and caps the list", () => {
    const older = Array.from({ length: CHAT_EXECUTION_LIMIT }, (_, i) =>
      execution(`old-${i}`, `2026-10-${String(i + 1).padStart(2, "0")}T10:00:00Z`),
    );
    const merged = mergeChatExecutions([older, [execution("new", "2026-11-03T10:00:00Z")]]);
    expect(merged).toHaveLength(CHAT_EXECUTION_LIMIT);
    expect(merged[0]?.id).toBe("new");
    expect(merged.map((e) => e.id)).not.toContain("old-0");
  });

  test("returns the shared empty reference when nothing ran", () => {
    expect(mergeChatExecutions([[], []])).toBe(NO_CHAT_EXECUTIONS);
  });
});
