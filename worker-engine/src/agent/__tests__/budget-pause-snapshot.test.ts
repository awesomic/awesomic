import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload, AgentEventType } from "../../shared/types/events.ts";
import { buildBudgetPauseSnapshot } from "../budget-pause-snapshot.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000014";

function envelope(
  seq: number,
  messageType: AgentEventType,
  content: AgentEventPayload,
  parentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `event-${seq}`,
    session_id: SESSION_ID,
    seq,
    role: messageType === "tool_result" ? "tool" : "assistant",
    message_type: messageType,
    content,
    parent_id: parentId,
    subagent_id: null,
    created_at: new Date(seq),
  };
}

describe("buildBudgetPauseSnapshot", () => {
  test("derives completed and pending Studio Plan work plus live files from the durable transcript", () => {
    const messages = [
      envelope(1, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "create-1",
        input: { subject: "Research references", active_form: "Researching references" },
      }),
      envelope(
        2,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "create-1",
          output: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  task_id: "task-1",
                  subject: "Research references",
                  status: "pending",
                }),
              },
            ],
          },
          isError: false,
        },
        "event-1",
      ),
      envelope(3, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "create-2",
        input: { subject: "Build landing page" },
      }),
      envelope(4, "tool_result", {
        type: "tool_result",
        toolUseId: "create-2",
        output: JSON.stringify({ task_id: "task-2", status: "pending" }),
        isError: false,
      }),
      envelope(5, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        toolUseId: "update-1",
        input: { task_id: "task-1", status: "completed" },
      }),
      envelope(6, "tool_result", {
        type: "tool_result",
        toolUseId: "update-1",
        output: { task_id: "task-1", status: "completed" },
        isError: false,
      }),
      envelope(7, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 120,
        mimeType: "text/html",
      }),
      envelope(8, "file_write", {
        type: "file_write",
        path: "old.css",
        size: 0,
        mimeType: "text/css",
        deletedAt: "2026-07-25T00:00:00.000Z",
      }),
      envelope(9, "file_write", {
        type: "file_write",
        path: "styles.css",
        size: 40,
        mimeType: "text/css",
      }),
    ];

    expect(buildBudgetPauseSnapshot(messages)).toEqual({
      completed: ["Research references"],
      pending: ["Build landing page"],
      files: ["index.html", "styles.css"],
    });
  });

  test("fails closed on malformed plan inputs/results and never includes budget values", () => {
    const messages = [
      envelope(1, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "bad-create",
        input: { subject: "", budget_usd: 25 },
      }),
      envelope(2, "tool_result", {
        type: "tool_result",
        toolUseId: "bad-create",
        output: '{"task_id":25,"subject":"leak $25"}',
        isError: false,
      }),
    ];

    expect(buildBudgetPauseSnapshot(messages)).toEqual({ completed: [], pending: [], files: [] });
  });
});
