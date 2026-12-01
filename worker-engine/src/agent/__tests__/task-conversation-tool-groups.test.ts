import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { TaskConversationRow } from "../task-conversation-query.ts";
import {
  buildTaskConversationDisplayItems,
  TOOL_GROUP_MAX_PREVIEWS,
  TOOL_GROUP_MAX_TOOL_NAMES,
  TOOL_GROUP_PREVIEW_MAX_BYTES,
  toolCallsWithoutResult,
  truncateTaskConversationPreview,
} from "../task-conversation-tool-groups.ts";

const sessionId = randomUUID();
const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");

function row(messageType: string, content: unknown, override: Partial<TaskConversationRow> = {}): TaskConversationRow {
  return {
    id: randomUUID(),
    sessionId,
    sessionCreatedAt,
    epochIndex: 2,
    seq: 7,
    role: "assistant",
    messageType,
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date("2026-07-20T10:01:00.000Z"),
    pairedToolResultContent: null,
    settlement: null,
    ...override,
  };
}

describe("task conversation tool groups", () => {
  test("bounds previews on UTF-8 bytes without splitting code points", () => {
    expect(truncateTaskConversationPreview("abcdef", 3)).toBe("abc");
    expect(truncateTaskConversationPreview("😀😀", 5)).toBe("😀");
    expect(truncateTaskConversationPreview("Привіт", 5)).toBe("Пр");
  });

  test("groups tool rows across boundaries and ignores malformed rows", () => {
    const session = randomUUID();
    const rows = [
      row("message", { type: "message", role: "assistant", text: "before" }, { sessionId: session, seq: 1 }),
      row(
        "tool_use",
        {
          type: "tool_use",
          toolName: "shell",
          input: { command: "echo hi" },
        },
        { sessionId: session, seq: 2 },
      ),
      row("malformed", { type: "malformed" }, { sessionId: session, seq: 3 }),
      row("tool_result", { type: "tool_result" }, { sessionId: session, seq: 4 }),
      row("thinking", { type: "thinking", text: "🤔" }, { sessionId: session, seq: 5 }),
      row("sub_agent", { type: "sub_agent", agentName: "researcher" }, { sessionId: session, seq: 6 }),
      row("message", { type: "message", role: "assistant", text: "after" }, { sessionId: session, seq: 7 }),
    ];
    const items = buildTaskConversationDisplayItems(rows);
    expect(items.map(({ item }) => item.type)).toEqual(["message", "tool_group", "message"]);
    expect(items[1]?.item).toMatchObject({
      id: `tool_group:${session}:2`,
      session_id: session,
      from_seq: 2,
      to_seq: 6,
      tool_names: ["shell"],
      call_count: 1,
      thinking_count: 1,
      subagent_count: 1,
      previews: ["shell: echo hi", "🤔", "researcher"],
      content_truncated: true,
    });
  });

  test("splits groups on session changes and keeps plan result alone hidden", () => {
    const otherSession = randomUUID();
    const plan = row(
      "tool_use",
      {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        input: { subject: "Plan", active_form: "Planning" },
      },
      { seq: 1 },
    );
    const planResult = row("tool_result", { type: "tool_result" }, { seq: 2 });
    const other = row("thinking", { type: "thinking", text: "next" }, { sessionId: otherSession, seq: 1 });
    const items = buildTaskConversationDisplayItems([plan, planResult, other]);
    expect(items.map(({ item }) => item.type)).toEqual(["plan_card", "tool_group"]);
    expect(items[1]?.item).toMatchObject({ session_id: otherSession, from_seq: 1, to_seq: 1 });
  });

  test("limits tool names and previews", () => {
    const rows = Array.from({ length: TOOL_GROUP_MAX_TOOL_NAMES + 5 }, (_, index) =>
      row(
        "tool_use",
        {
          type: "tool_use",
          toolName: `tool-${index}`,
          input: { description: `${index}-${"x".repeat(TOOL_GROUP_PREVIEW_MAX_BYTES)}` },
        },
        { seq: index + 1 },
      ),
    );
    const item = buildTaskConversationDisplayItems(rows)[0]?.item;
    expect(item?.type).toBe("tool_group");
    const previews = item && item.type === "tool_group" ? item.previews : [];
    expect(item && item.type === "tool_group" ? item.tool_names : []).toHaveLength(TOOL_GROUP_MAX_TOOL_NAMES);
    expect(previews).toHaveLength(TOOL_GROUP_MAX_PREVIEWS);
    for (const preview of previews) {
      expect(Buffer.byteLength(preview, "utf8")).toBe(TOOL_GROUP_PREVIEW_MAX_BYTES);
    }
  });

  test("keeps a call's result in its group when a readable row sits between them", () => {
    const call = row("tool_use", { type: "tool_use", toolName: "Write", input: { file_path: "a.ts" } }, { seq: 1 });
    const file = row("file_write", { type: "file_write", path: "a.ts", size: 4, mimeType: "text/plain" }, { seq: 2 });
    const result = row("tool_result", { type: "tool_result" }, { seq: 3, role: "tool", parentId: call.id });
    const items = buildTaskConversationDisplayItems([call, file, result]);
    expect(items.map(({ item }) => item.type)).toEqual(["tool_group", "file"]);
    expect(items[0]?.item).toMatchObject({ from_seq: 1, to_seq: 3, call_count: 1 });
  });

  test("extends a group to a result that sits on a newer page", () => {
    const call = row("tool_use", { type: "tool_use", toolName: "Bash", input: { command: "ls" } }, { seq: 1 });
    const thinking = row("thinking", { type: "thinking", text: "hm" }, { seq: 2 });
    const items = buildTaskConversationDisplayItems([call, thinking], {}, new Map([[call.id, 9]]));
    expect(items[0]?.item).toMatchObject({ from_seq: 1, to_seq: 9 });
  });

  test("names only the calls whose result is not among the rows", () => {
    const answered = row("tool_use", { type: "tool_use", toolName: "Bash" }, { seq: 1 });
    const result = row("tool_result", { type: "tool_result" }, { seq: 2, parentId: answered.id });
    const open = row("tool_use", { type: "tool_use", toolName: "Bash" }, { seq: 3 });
    expect(toolCallsWithoutResult([answered, result, open])).toEqual([open.id]);
  });

  test("sends calls per tool only when the reader asks for them", () => {
    const rows = [
      row("tool_use", { type: "tool_use", toolName: "Read", input: {} }, { sessionId, seq: 1 }),
      row("tool_use", { type: "tool_use", toolName: "Read", input: {} }, { sessionId, seq: 2 }),
      row("tool_use", { type: "tool_use", toolName: "Bash", input: {} }, { sessionId, seq: 3 }),
    ];
    const asked = buildTaskConversationDisplayItems(rows, { includeToolCalls: true })[0]?.item;
    expect(asked && asked.type === "tool_group" ? asked.tool_calls : null).toEqual([
      { name: "Read", count: 2 },
      { name: "Bash", count: 1 },
    ]);
    const notAsked = buildTaskConversationDisplayItems(rows)[0]?.item;
    expect(notAsked && notAsked.type === "tool_group" ? "tool_calls" in notAsked : null).toBe(false);
  });
});
