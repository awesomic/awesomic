/**
 * agent/events.ts — SDK Message → AgentEventEnvelope mapping.
 *
 * One snapshot per SDK message kind. Locks:
 *   * fan-out (assistant message with multi-block content → N envelopes)
 *   * `parent_id` linking between tool_use and tool_result
 *   * `subagent_id` propagation when parent_tool_use_id is set
 *   * lifecycle envelopes from system/init + result messages
 *   * sub_agent envelopes from task_started + task_notification
 *   * empty-content edge cases (no echo of synthetic prompts)
 */

import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mapSdkMessageToEvents, newMapContext } from "../events.ts";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const FIXED_NOW = new Date("2026-05-13T12:00:00Z");

function ctx(startSeq = 0) {
  return { ...newMapContext(SESSION_ID, startSeq), now: () => FIXED_NOW };
}

describe("mapSdkMessageToEvents — assistant", () => {
  test("text block → one message envelope", () => {
    const c = ctx();
    const msg = {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Hello" }] },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events).toHaveLength(1);
    expect(events[0]?.role).toBe("assistant");
    expect(events[0]?.message_type).toBe("message");
    expect(events[0]?.content).toMatchObject({ type: "message", text: "Hello" });
    expect(events[0]?.parent_id).toBeNull();
    expect(events[0]?.subagent_id).toBeNull();
    expect(events[0]?.seq).toBe(1);
  });

  test("multi-block content fans out into N envelopes with sequential seqs", () => {
    const c = ctx();
    const msg = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me plan…" },
          { type: "text", text: "Here's the result" },
          { type: "tool_use", id: "tu_1", name: "Read", input: { path: "./design.md" } },
        ],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events).toHaveLength(3);
    expect(events.map((e) => e.message_type)).toEqual(["thinking", "message", "tool_use"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  test("tool_use block populates toolUseParents map for later tool_result", () => {
    const c = ctx();
    const assistant = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_42", name: "Edit", input: { file_path: "./x" } }],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const toolUseEvents = mapSdkMessageToEvents(assistant, c);
    expect(toolUseEvents).toHaveLength(1);
    expect(c.toolUseParents.get("tu_42")).toBe(toolUseEvents[0]?.id);

    const userResult = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_42", content: "ok", is_error: false }],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const resultEvents = mapSdkMessageToEvents(userResult, c);
    expect(resultEvents).toHaveLength(1);
    expect(resultEvents[0]?.message_type).toBe("tool_result");
    expect(resultEvents[0]?.parent_id).toBe(toolUseEvents[0]?.id);
    expect(resultEvents[0]?.content).toMatchObject({ toolUseId: "tu_42", isError: false, output: "ok" });
  });

  test("parent_tool_use_id propagates as subagentId on every block", () => {
    const c = ctx();
    const msg = {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "subagent reply" }] },
      parent_tool_use_id: "tu_parent",
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events[0]?.subagent_id).toBe("tu_parent");
    expect(events[0]?.content).toMatchObject({ subagentId: "tu_parent" });
  });

  test("empty text block is filtered out", () => {
    const c = ctx();
    const msg = {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "   " }] },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    expect(mapSdkMessageToEvents(msg, c)).toEqual([]);
  });

  test("error field becomes a recoverable / non-recoverable error envelope", () => {
    const c = ctx();
    const msg = {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      error: "rate_limit",
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events.find((e) => e.message_type === "error")?.content).toMatchObject({
      type: "error",
      message: "rate_limit",
      recoverable: true,
    });
  });
});

describe("mapSdkMessageToEvents — system & result", () => {
  test("system/init → lifecycle:running envelope", () => {
    const c = ctx();
    const msg = {
      type: "system",
      subtype: "init",
      agents: ["designer"],
      apiKeySource: "user",
      claude_code_version: "2.1.140",
      cwd: "/tmp",
      tools: [],
      mcp_servers: [],
      model: "claude-opus-4-7",
      permissionMode: "default",
      slash_commands: [],
      output_style: "default",
      skills: [],
      plugins: [],
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events).toHaveLength(1);
    expect(events[0]?.content).toMatchObject({ type: "lifecycle", status: "running" });
  });

  test("result success → lifecycle:idle", () => {
    const c = ctx();
    const msg = {
      type: "result",
      subtype: "success",
      duration_ms: 100,
      duration_api_ms: 80,
      is_error: false,
      num_turns: 1,
      result: "ok",
      session_id: "s",
      total_cost_usd: 0.001,
      usage: {} as never,
      uuid: "u",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events[0]?.content).toMatchObject({ type: "lifecycle", status: "idle" });
  });

  test("result non-success → lifecycle:error", () => {
    const c = ctx();
    const msg = {
      type: "result",
      subtype: "error_max_turns",
      duration_ms: 100,
      duration_api_ms: 80,
      is_error: true,
      num_turns: 5,
      session_id: "s",
      total_cost_usd: 0,
      usage: {} as never,
      uuid: "u",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events[0]?.content).toMatchObject({ type: "lifecycle", status: "error" });
  });
});

describe("mapSdkMessageToEvents — subagent task lifecycle", () => {
  test("system/task_started → sub_agent:started envelope (description as agentName placeholder)", () => {
    const c = ctx();
    const msg = {
      type: "system",
      subtype: "task_started",
      task_id: "task-42",
      description: "Research SaaS pricing pages",
      task_type: "subagent",
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events).toHaveLength(1);
    expect(events[0]?.content).toMatchObject({
      type: "sub_agent",
      kind: "started",
      agentName: "Research SaaS pricing pages",
      subagentId: "task-42",
    });
    expect(events[0]?.subagent_id).toBe("task-42");
  });

  test("system/task_notification completed → sub_agent:completed", () => {
    const c = ctx();
    const msg = {
      type: "system",
      subtype: "task_notification",
      task_id: "task-42",
      status: "completed",
      output_file: "/tmp/out.txt",
      summary: "done",
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events[0]?.content).toMatchObject({ type: "sub_agent", kind: "completed", subagentId: "task-42" });
  });

  test("system/task_notification failed → sub_agent:errored", () => {
    const c = ctx();
    const msg = {
      type: "system",
      subtype: "task_notification",
      task_id: "task-99",
      status: "failed",
      output_file: "",
      summary: "boom",
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events[0]?.content).toMatchObject({ type: "sub_agent", kind: "errored", subagentId: "task-99" });
  });
});

describe("mapSdkMessageToEvents — synthetic / edge cases", () => {
  test("user message with string content is dropped (synthetic prompt)", () => {
    const c = ctx();
    const msg = {
      type: "user",
      message: { role: "user", content: "resume prompt" },
      parent_tool_use_id: null,
    } as unknown as SDKMessage;
    expect(mapSdkMessageToEvents(msg, c)).toEqual([]);
  });

  test("unknown system subtype yields no events", () => {
    const c = ctx();
    const msg = {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 100 },
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    expect(mapSdkMessageToEvents(msg, c)).toEqual([]);
  });

  test("newMapContext seq counter respects startSeq", () => {
    const c = ctx(100);
    const msg = {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "x" }] },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "s",
    } as unknown as SDKMessage;
    const events = mapSdkMessageToEvents(msg, c);
    expect(events[0]?.seq).toBe(101);
  });
});
