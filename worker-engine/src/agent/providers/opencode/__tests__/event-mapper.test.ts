import { describe, expect, test } from "bun:test";
import {
  QUESTION_NEXT_TURN_TOOL_RESULT,
  SOMIC_QUESTION_MCP_SERVER,
  SOMIC_QUESTION_TOOL,
  SOMIC_QUESTION_TOOL_NAME,
} from "../../../capabilities/question-tool.ts";
import {
  isNextTurnQuestionToolResult,
  isQuestionToolName,
  questionToolCallKey,
} from "../../../next-turn-question-close.ts";
import { canonicalizeOpenCodeMcpToolName, mapOpenCodeJsonEvent, sessionIdFromOpenCodeEvent } from "../event-mapper.ts";

describe("mapOpenCodeJsonEvent", () => {
  test("keeps the next-turn question result recognisable from OpenCode's string output", () => {
    const events = mapOpenCodeJsonEvent(
      {
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          type: "tool",
          callID: "question-1",
          tool: `${SOMIC_QUESTION_MCP_SERVER}_${SOMIC_QUESTION_TOOL_NAME}`,
          state: { status: "completed", input: {}, output: QUESTION_NEXT_TURN_TOOL_RESULT },
        },
      },
      { mcpServerNames: [SOMIC_QUESTION_MCP_SERVER] },
    );
    const questionIds = new Set(
      events.flatMap((event) =>
        event.type === "tool_use" && isQuestionToolName(event.toolName)
          ? [questionToolCallKey(event.subagentId, event.toolUseId)]
          : [],
      ),
    );
    const result = events.find((event) => event.type === "tool_result");

    expect(events[0]).toEqual({
      type: "tool_use",
      toolName: SOMIC_QUESTION_TOOL,
      toolUseId: "question-1",
      input: {},
    });
    expect(result).toMatchObject({ type: "tool_result", toolUseId: "question-1" });
    expect(result && isNextTurnQuestionToolResult(result, questionIds)).toBe(true);
  });

  test("maps session and assistant message events", () => {
    expect(mapOpenCodeJsonEvent({ type: "session.created", id: "oc-1", model: "z-ai/glm-5.2" })).toEqual([
      { type: "session.started", provider: "opencode", providerSessionId: "oc-1", model: "z-ai/glm-5.2" },
    ]);
    expect(mapOpenCodeJsonEvent({ type: "message", text: "Done" }, { model: "z-ai/glm-5.2" })).toEqual([
      { type: "message", role: "assistant", text: "Done", model: "z-ai/glm-5.2" },
    ]);
  });

  test("maps the OpenCode `text` part (TextPart) to an assistant message", () => {
    expect(
      mapOpenCodeJsonEvent({ type: "text", text: "Hi there", messageID: "m1" }, { model: "z-ai/glm-5.2" }),
    ).toEqual([{ type: "message", role: "assistant", text: "Hi there", model: "z-ai/glm-5.2" }]);
  });

  test("maps live OpenCode nested text parts to assistant messages", () => {
    expect(
      mapOpenCodeJsonEvent(
        {
          type: "text",
          sessionID: "ses_1",
          part: { type: "text", text: "OK", messageID: "msg_1" },
        },
        { model: "z-ai/glm-5.2" },
      ),
    ).toEqual([{ type: "message", role: "assistant", text: "OK", model: "z-ai/glm-5.2" }]);
  });

  test("maps live OpenCode step-finish parts to usage deltas and the step's prompt size", () => {
    expect(
      mapOpenCodeJsonEvent(
        {
          type: "step_finish",
          part: {
            type: "step-finish",
            cost: 0.0074304,
            tokens: { input: 7812, output: 3, reasoning: 0, cache: { read: 4 } },
          },
        },
        { model: "z-ai/glm-5.2" },
      ),
    ).toEqual([
      {
        type: "usage.delta",
        model: "z-ai/glm-5.2",
        costUsd: 0.0074304,
        usage: { inputTokens: 7812, outputTokens: 3, reasoningTokens: 0, cacheReadInputTokens: 4 },
      },
      // One step is one request: uncached input + cache read is its whole prompt.
      { type: "context.observed", contextTokens: 7816 },
    ]);
  });

  // A `task` subagent runs in a child session with its own window; its steps
  // bill but never size the run's context.
  test("only the run's own session reports a context size", () => {
    const state = { emittedToolUseIds: new Set<string>() };
    const step = (sessionID: string, input: number) =>
      mapOpenCodeJsonEvent(
        { type: "step_finish", sessionID, part: { type: "step-finish", tokens: { input, output: 1 } } },
        { state },
      );

    expect(step("ses_root", 20_000)).toContainEqual({ type: "context.observed", contextTokens: 20_000 });
    const child = step("ses_child", 300_000);
    expect(child.map((event) => event.type)).toEqual(["usage.delta"]);
    expect(step("ses_root", 21_000)).toContainEqual({ type: "context.observed", contextTokens: 21_000 });
  });

  test("maps captured OpenCode completed tool_use parts to reasoning, tool use, and result", () => {
    const events = mapOpenCodeJsonEvent(
      {
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          id: "prt_1",
          type: "tool",
          callID: "call_read_1",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "/workspace/package.json" },
            output: "<content>ok</content>",
          },
          metadata: {
            openrouter: {
              reasoning_details: [{ type: "reasoning.text", text: "Let me read the file.", format: "unknown" }],
            },
          },
        },
      },
      { model: "z-ai/glm-5.2", state: { emittedToolUseIds: new Set(), emittedReasoningKeys: new Set() } },
    );

    expect(events).toEqual([
      { type: "thinking", text: "Let me read the file." },
      { type: "tool_use", toolName: "read", toolUseId: "call_read_1", input: { filePath: "/workspace/package.json" } },
      { type: "tool_result", toolUseId: "call_read_1", output: "<content>ok</content>", isError: false },
    ]);
  });

  test("maps verbatim OpenCode reasoning metadata captured from opencode-ai@1.3.2", () => {
    const events = mapOpenCodeJsonEvent(
      {
        type: "tool_use",
        timestamp: 1783106007005,
        sessionID: "ses_0d699af7fffet1F47kPJ27ZVyJ",
        part: {
          id: "prt_f29666f0500149CW0Uat2aWBbM",
          sessionID: "ses_0d699af7fffet1F47kPJ27ZVyJ",
          messageID: "msg_f296651ae001hjsYlLqBxlrhHy",
          type: "tool",
          callID: "019f29666c19eeb195c961843886dfe6",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "ls", description: "List files in current directory" },
            output:
              "catalog.err\ncatalog.jsonl\nsandbox-parity.err\nsandbox-parity.jsonl\nwith-reasoning.err\nwith-reasoning.jsonl\n",
            title: "List files in current directory",
          },
          metadata: {
            openrouter: {
              reasoning_details: [
                {
                  type: "reasoning.text",
                  text: "The user wants me to list files in the current directory using a tool.",
                  format: "unknown",
                  index: 0,
                },
              ],
            },
          },
        },
      },
      { model: "z-ai/glm-5.2", state: { emittedToolUseIds: new Set(), emittedReasoningKeys: new Set() } },
    );

    expect(events).toEqual([
      { type: "thinking", text: "The user wants me to list files in the current directory using a tool." },
      {
        type: "tool_use",
        toolName: "bash",
        toolUseId: "019f29666c19eeb195c961843886dfe6",
        input: { command: "ls", description: "List files in current directory" },
      },
      {
        type: "tool_result",
        toolUseId: "019f29666c19eeb195c961843886dfe6",
        output:
          "catalog.err\ncatalog.jsonl\nsandbox-parity.err\nsandbox-parity.jsonl\nwith-reasoning.err\nwith-reasoning.jsonl\n",
        isError: false,
      },
    ]);
  });

  test("preserves Studio Plan MCP tool names from OpenCode events", () => {
    const events = mapOpenCodeJsonEvent(
      {
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          id: "prt_plan_1",
          type: "tool",
          callID: "call_plan_1",
          tool: "mcp__studio_plan__plan_create",
          state: {
            status: "completed",
            input: { subject: "Inspect runtime wiring" },
            output: JSON.stringify({ task_id: "1", status: "pending" }),
          },
        },
      },
      { model: "z-ai/glm-5.2", state: { emittedToolUseIds: new Set(), emittedReasoningKeys: new Set() } },
    );

    expect(events).toEqual([
      {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "call_plan_1",
        input: { subject: "Inspect runtime wiring" },
      },
      {
        type: "tool_result",
        toolUseId: "call_plan_1",
        output: JSON.stringify({ task_id: "1", status: "pending" }),
        isError: false,
      },
    ]);
  });

  test("dedupes pending and running updates for the same OpenCode call id", () => {
    const state = { emittedToolUseIds: new Set<string>() };
    const pending = {
      type: "tool",
      part: { type: "tool", callID: "call_1", tool: "read", state: { status: "pending", input: { filePath: "a" } } },
    };
    const running = {
      type: "tool",
      part: { type: "tool", callID: "call_1", tool: "read", state: { status: "running", input: { filePath: "a" } } },
    };

    expect(mapOpenCodeJsonEvent(pending, { state })).toEqual([
      { type: "tool_use", toolName: "read", toolUseId: "call_1", input: { filePath: "a" } },
    ]);
    expect(mapOpenCodeJsonEvent(running, { state })).toEqual([]);
  });

  test("correlates completed updates after an emitted OpenCode tool use", () => {
    const state = { emittedToolUseIds: new Set<string>() };
    mapOpenCodeJsonEvent(
      {
        type: "tool",
        part: { type: "tool", callID: "call_1", tool: "read", state: { status: "running", input: { filePath: "a" } } },
      },
      { state },
    );

    expect(
      mapOpenCodeJsonEvent(
        {
          type: "tool",
          part: {
            type: "tool",
            callID: "call_1",
            tool: "read",
            state: { status: "completed", input: { filePath: "a" }, output: "ok" },
          },
        },
        { state },
      ),
    ).toEqual([{ type: "tool_result", toolUseId: "call_1", output: "ok", isError: false }]);
  });

  test("maps errored OpenCode tool states to errored tool results", () => {
    expect(
      mapOpenCodeJsonEvent({
        type: "tool",
        part: {
          type: "tool",
          callID: "call_1",
          tool: "bash",
          state: { status: "error", input: { command: "nope" }, error: "failed" },
        },
      }),
    ).toEqual([
      { type: "tool_use", toolName: "bash", toolUseId: "call_1", input: { command: "nope" } },
      { type: "tool_result", toolUseId: "call_1", output: "failed", isError: true },
    ]);
  });

  test("maps reasoning parts to thinking", () => {
    expect(
      mapOpenCodeJsonEvent({
        type: "reasoning",
        sessionID: "ses_1",
        part: { type: "reasoning", text: "Checking the code path." },
      }),
    ).toEqual([{ type: "thinking", text: "Checking the code path." }]);
  });

  test("uses nested part.type when OpenCode wraps the part in a generic envelope", () => {
    expect(
      mapOpenCodeJsonEvent({
        type: "part",
        sessionID: "ses_1",
        part: { type: "reasoning", text: "The generic wrapper still carries reasoning." },
      }),
    ).toEqual([{ type: "thinking", text: "The generic wrapper still carries reasoning." }]);
  });

  test("canonicalizes an OpenCode-flattened MCP tool name to mcp__server__tool", () => {
    // OpenCode emits `imagegen_edit_image`; usage billing and tool-identity
    // consumers match on `mcp__imagegen__edit_image`.
    const events = mapOpenCodeJsonEvent(
      {
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          id: "prt_img_1",
          type: "tool",
          callID: "call_img_1",
          tool: "imagegen_edit_image",
          state: {
            status: "completed",
            input: { image_url: "images/src.png", instruction: "upscale" },
            output: JSON.stringify({ workspace_path: "images/out.jpg" }),
          },
        },
      },
      {
        model: "moonshotai/kimi-k3",
        state: { emittedToolUseIds: new Set(), emittedReasoningKeys: new Set() },
        mcpServerNames: ["imagegen", "browser", "somic_user"],
      },
    );
    expect(events).toEqual([
      {
        type: "tool_use",
        toolName: "mcp__imagegen__edit_image",
        toolUseId: "call_img_1",
        input: { image_url: "images/src.png", instruction: "upscale" },
      },
      {
        type: "tool_result",
        toolUseId: "call_img_1",
        output: JSON.stringify({ workspace_path: "images/out.jpg" }),
        isError: false,
      },
    ]);
  });

  test("canonicalizeOpenCodeMcpToolName only rewrites known-server MCP tools", () => {
    const servers = ["imagegen", "somic_user"];
    expect(canonicalizeOpenCodeMcpToolName("imagegen_generate_image", servers)).toBe("mcp__imagegen__generate_image");
    // Longest matching server name wins so an underscore-bearing server splits correctly.
    expect(canonicalizeOpenCodeMcpToolName("somic_user_whoami", servers)).toBe("mcp__somic_user__whoami");
    // Built-in tools and already-canonical names pass through untouched.
    expect(canonicalizeOpenCodeMcpToolName("bash", servers)).toBe("bash");
    expect(canonicalizeOpenCodeMcpToolName("read", servers)).toBe("read");
    expect(canonicalizeOpenCodeMcpToolName("mcp__imagegen__edit_image", servers)).toBe("mcp__imagegen__edit_image");
    // No configured servers → no rewrite.
    expect(canonicalizeOpenCodeMcpToolName("imagegen_edit_image", undefined)).toBe("imagegen_edit_image");
  });

  test("keeps legacy flat tool shapes working", () => {
    expect(mapOpenCodeJsonEvent({ type: "tool", tool: "read", id: "legacy_1", input: { path: "a" } })).toEqual([
      { type: "tool_use", toolName: "read", toolUseId: "legacy_1", input: { path: "a" } },
    ]);
    expect(mapOpenCodeJsonEvent({ type: "tool.result", id: "legacy_1", output: "ok" })).toEqual([
      { type: "tool_result", toolUseId: "legacy_1", output: "ok", isError: false },
    ]);
  });

  test("maps terminal usage and cost", () => {
    expect(
      mapOpenCodeJsonEvent({
        type: "session.completed",
        model: "z-ai/glm-5.2",
        costUsd: 0.01,
        usage: { inputTokens: 10, outputTokens: 4, reasoningTokens: 2 },
      }),
    ).toEqual([
      {
        type: "session.completed",
        model: "z-ai/glm-5.2",
        costUsd: 0.01,
        usage: { inputTokens: 10, outputTokens: 4, reasoningTokens: 2 },
      },
    ]);
  });

  test("surfaces the nested error.data.message the CLI uses for model/broker failures", () => {
    // Verified CLI shapes: {"type":"error","error":{"name":"UnknownError","data":
    // {"message":"Model not found: …"}}} and APIError with data.message.
    const events = mapOpenCodeJsonEvent({
      type: "error",
      error: { name: "APIError", data: { message: "Invalid or revoked sandbox token" } },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "session.error",
      message: "Invalid or revoked sandbox token",
      providerOrigin: true,
    });
  });

  test("does not attribute a synthesized OpenCode fallback when no provider string exists", () => {
    const events = mapOpenCodeJsonEvent({ type: "error", error: { code: "unknown" } });
    expect(events).toEqual([{ type: "session.error", message: "OpenCode turn failed", recoverable: false }]);
  });
});

describe("sessionIdFromOpenCodeEvent", () => {
  test("lifts the top-level sessionID a `run --format json` part carries", () => {
    expect(sessionIdFromOpenCodeEvent({ type: "step_start", sessionID: "ses_1", part: { type: "step-start" } })).toBe(
      "ses_1",
    );
    expect(sessionIdFromOpenCodeEvent({ type: "text", session_id: "ses_2" })).toBe("ses_2");
  });

  test("returns null for events without a session id (never the part id)", () => {
    expect(sessionIdFromOpenCodeEvent({ type: "step_start", part: { id: "prt_x" } })).toBeNull();
    expect(sessionIdFromOpenCodeEvent("not-an-object")).toBeNull();
    expect(sessionIdFromOpenCodeEvent(null)).toBeNull();
  });
});
