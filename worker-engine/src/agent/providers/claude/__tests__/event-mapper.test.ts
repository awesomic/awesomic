import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_MESSAGE_DELTA_EVENT } from "../../../../shared/types/events.ts";
import { QUESTION_NEXT_TURN_TOOL_RESULT, SOMIC_QUESTION_TOOL } from "../../../capabilities/question-tool.ts";
import {
  isNextTurnQuestionToolResult,
  isQuestionToolName,
  questionToolCallKey,
} from "../../../next-turn-question-close.ts";
import { createClaudeEventMapState, mapClaudeMessage } from "../event-mapper.ts";
import { MAX_SUBAGENT_FAILURE_CAUSE_LENGTH } from "../subagent-failure-cause.ts";

describe("mapClaudeMessage", () => {
  // A notification from a running process arrives after its `system/init`.
  const inProcess = () => ({ ...createClaudeEventMapState(), initSeen: true });
  test("keeps the next-turn question result recognisable from Claude text blocks", () => {
    const state = createClaudeEventMapState();
    const toolUse = mapClaudeMessage(
      {
        type: "assistant",
        parent_tool_use_id: "task-tool-1",
        uuid: "question-call",
        session_id: "claude-session-1",
        message: {
          content: [{ type: "mcp_tool_use", id: "question-1", name: SOMIC_QUESTION_TOOL, input: {} }],
        },
      } as never,
      state,
    );
    const toolResult = mapClaudeMessage(
      {
        type: "user",
        parent_tool_use_id: "task-tool-1",
        uuid: "question-result",
        session_id: "claude-session-1",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "question-1",
              content: [{ type: "text", text: QUESTION_NEXT_TURN_TOOL_RESULT }],
            },
          ],
        },
      } as never,
      state,
    );
    const events = [...toolUse, ...toolResult];
    const questionIds = new Set(
      events.flatMap((event) =>
        event.type === "tool_use" && isQuestionToolName(event.toolName)
          ? [questionToolCallKey(event.subagentId, event.toolUseId)]
          : [],
      ),
    );
    const result = events.find((event) => event.type === "tool_result");

    expect(toolUse).toEqual([
      {
        type: "tool_use",
        toolName: SOMIC_QUESTION_TOOL,
        toolUseId: "question-1",
        input: {},
        subagentId: "task-tool-1",
      },
    ]);
    expect(result).toMatchObject({ type: "tool_result", toolUseId: "question-1", subagentId: "task-tool-1" });
    expect(result && isNextTurnQuestionToolResult(result, questionIds)).toBe(true);
  });

  test("reports a root request's whole prompt as the context size, but never a subagent's", () => {
    const assistant = (parentToolUseId: string | null) =>
      mapClaudeMessage(
        {
          type: "assistant",
          parent_tool_use_id: parentToolUseId,
          uuid: `assistant-${parentToolUseId ?? "root"}`,
          session_id: "claude-session-1",
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            content: [],
            usage: {
              input_tokens: 30,
              cache_read_input_tokens: 175_700,
              cache_creation_input_tokens: 3_070,
              output_tokens: 400,
            },
          },
        } as never,
        createClaudeEventMapState(),
      );

    const root = assistant(null);
    expect(root.map((event) => event.type)).toEqual(["usage.delta", "context.observed"]);
    expect(root[1]).toEqual({ type: "context.observed", contextTokens: 178_800 });
    // A Task-tool subagent bills, but its own window is not the parent's context.
    expect(assistant("task-tool-1").map((event) => event.type)).toEqual(["usage.delta"]);
  });

  test("maps SDK text stream events to the named provider-message delta contract", () => {
    expect(AGENT_MESSAGE_DELTA_EVENT).toBe("message.delta");
    const state = createClaudeEventMapState();
    expect(
      mapClaudeMessage(
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "provider-message-1" },
          },
          parent_tool_use_id: null,
          uuid: "stream-event-start",
          session_id: "claude-session-1",
        } as never,
        state,
      ),
    ).toEqual([]);
    expect(
      mapClaudeMessage(
        {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hel" },
          },
          parent_tool_use_id: null,
          uuid: "stream-event-delta",
          session_id: "claude-session-1",
        } as never,
        state,
      ),
    ).toEqual([
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "Hel",
      },
    ]);
  });

  test("attributes SDK text stream events to their Task-tool subagent", () => {
    const state = createClaudeEventMapState();
    expect(
      mapClaudeMessage(
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "provider-subagent-message-1" },
          },
          parent_tool_use_id: "task-tool-1",
          uuid: "subagent-stream-start",
          session_id: "claude-session-1",
        } as never,
        state,
      ),
    ).toEqual([]);
    expect(
      mapClaudeMessage(
        {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Researching" },
          },
          parent_tool_use_id: "task-tool-1",
          uuid: "subagent-stream-delta",
          session_id: "claude-session-1",
        } as never,
        state,
      ),
    ).toEqual([
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-subagent-message-1",
        textDelta: "Researching",
        subagentId: "task-tool-1",
      },
    ]);
  });

  test("keeps the provider message id across intermediate assistant thinking snapshots", () => {
    const state = createClaudeEventMapState();
    const map = (message: unknown) => mapClaudeMessage(message as never, state);

    expect(
      map({
        type: "stream_event",
        event: {
          type: "message_start",
          message: { id: "provider-message-1" },
        },
        parent_tool_use_id: null,
        uuid: "stream-event-start",
        session_id: "claude-session-1",
      }),
    ).toEqual([]);
    expect(
      map({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Working" },
        },
        parent_tool_use_id: null,
        uuid: "stream-event-thinking-delta",
        session_id: "claude-session-1",
      }),
    ).toEqual([]);
    expect(
      map({
        type: "assistant",
        message: {
          id: "provider-message-1",
          role: "assistant",
          content: [{ type: "thinking", thinking: "Working" }],
        },
        parent_tool_use_id: null,
        uuid: "assistant-thinking-snapshot",
        session_id: "claude-session-1",
      }),
    ).toEqual([{ type: "thinking", text: "Working", subagentId: undefined }]);
    expect(
      map({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Done" },
        },
        parent_tool_use_id: null,
        uuid: "stream-event-text-delta",
        session_id: "claude-session-1",
      }),
    ).toEqual([
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "Done",
      },
    ]);
    expect(
      map({
        type: "assistant",
        message: {
          id: "provider-message-1",
          role: "assistant",
          content: [{ type: "text", text: "Done" }],
        },
        parent_tool_use_id: null,
        uuid: "assistant-final-snapshot",
        session_id: "claude-session-1",
      }),
    ).toEqual([
      {
        type: "message",
        role: "assistant",
        text: "Done",
        messageId: "provider-message-1",
        subagentId: undefined,
        model: undefined,
      },
    ]);
  });

  test("clears the provider message id at message_stop without leaking it into another message", () => {
    const state = createClaudeEventMapState();
    const map = (message: unknown) => mapClaudeMessage(message as never, state);
    const textDelta = (text: string) => ({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
      parent_tool_use_id: null,
      uuid: `stream-event-${text}`,
      session_id: "claude-session-1",
    });

    map({
      type: "stream_event",
      event: {
        type: "message_start",
        message: { id: "provider-message-1" },
      },
      parent_tool_use_id: null,
      uuid: "stream-event-start-1",
      session_id: "claude-session-1",
    });
    expect(
      map({
        type: "stream_event",
        event: { type: "message_stop" },
        parent_tool_use_id: null,
        uuid: "stream-event-stop-1",
        session_id: "claude-session-1",
      }),
    ).toEqual([]);
    expect(map(textDelta("late"))).toEqual([]);

    map({
      type: "stream_event",
      event: {
        type: "message_start",
        message: { id: "provider-message-2" },
      },
      parent_tool_use_id: null,
      uuid: "stream-event-start-2",
      session_id: "claude-session-1",
    });
    expect(map(textDelta("Next"))).toEqual([
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-2",
        textDelta: "Next",
      },
    ]);
  });

  test("drops non-text and malformed stream events at the provider boundary", () => {
    const state = createClaudeEventMapState();
    expect(
      mapClaudeMessage(
        {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: "{}" },
          },
          parent_tool_use_id: null,
          uuid: "stream-event-input",
          session_id: "claude-session-1",
        } as never,
        state,
      ),
    ).toEqual([]);
    expect(
      mapClaudeMessage(
        {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "" },
          },
          parent_tool_use_id: null,
          uuid: "stream-event-empty",
          session_id: "claude-session-1",
        } as never,
        state,
      ),
    ).toEqual([]);
  });

  test("summarizes init metadata without retaining MCP status or schemas", () => {
    const events = mapClaudeMessage({
      type: "system",
      subtype: "init",
      session_id: "claude-session-init",
      model: "claude-opus-4-8",
      claude_code_version: "2.1.198",
      tools: ["Read", "Write"],
      mcp_servers: [
        { name: "browser", status: "connected", tools: [{ name: "browse_url", inputSchema: { type: "object" } }] },
        { name: "studio_plan", status: "connected" },
      ],
    } as never);

    expect(events).toEqual([
      {
        type: "session.started",
        provider: "claude",
        providerSessionId: "claude-session-init",
        model: "claude-opus-4-8",
        providerInit: {
          provider: "claude",
          model: "claude-opus-4-8",
          claude_code_version: "2.1.198",
          tool_count: 2,
          tool_names: ["Read", "Write"],
          mcp_server_count: 2,
          mcp_server_names: ["browser", "studio_plan"],
        },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("connected");
    expect(JSON.stringify(events)).not.toContain("inputSchema");
  });

  test("maps raw SDK JSONL fixture to normalized events", async () => {
    const raw = await readFixture("basic.jsonl");
    const events = raw.flatMap((line) => mapClaudeMessage(JSON.parse(line) as never));

    expect(events.map((event) => event.type)).toEqual([
      "session.started",
      "thinking",
      "message",
      "tool_use",
      "tool_result",
      "session.completed",
    ]);
    expect(events[0]).toEqual({
      type: "session.started",
      provider: "claude",
      providerSessionId: "claude-session-1",
      model: "claude-haiku-4-5",
      providerInit: {
        provider: "claude",
        model: "claude-haiku-4-5",
        tool_count: 1,
        tool_names: ["Read"],
        mcp_server_count: 0,
        mcp_server_names: [],
      },
    });
    expect(events.find((event) => event.type === "tool_use")).toEqual({
      type: "tool_use",
      toolName: "Write",
      toolUseId: "toolu_1",
      input: { file_path: "index.html", content: "OK" },
      subagentId: undefined,
    });
  });

  test("attaches model to assistant text events when the SDK message includes it", () => {
    const events = mapClaudeMessage({
      type: "assistant",
      session_id: "claude-session-1",
      message: {
        id: "provider-message-final",
        role: "assistant",
        model: "claude-opus-4-7",
        content: [{ type: "text", text: "Done." }],
      },
      parent_tool_use_id: null,
      uuid: "u",
    } as never);

    expect(events.find((event) => event.type === "message")).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Done.",
      messageId: "provider-message-final",
      model: "claude-opus-4-7",
    });
  });

  test("maps task_started with the subagent type and task_notification with its tool_use count", () => {
    const started = mapClaudeMessage({
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      description: "Organize the project files",
      subagent_type: "file-organizer",
      session_id: "claude-session-1",
      uuid: "u",
    } as never);
    expect(started).toEqual([
      {
        type: "subagent.started",
        agentName: "Organize the project files",
        agentType: "file-organizer",
        subagentId: "task-1",
      },
    ]);

    const completed = mapClaudeMessage({
      type: "system",
      subtype: "task_notification",
      task_id: "task-1",
      status: "completed",
      output_file: "out",
      summary: "done",
      usage: { total_tokens: 10, tool_uses: 0, duration_ms: 5 },
      session_id: "claude-session-1",
      uuid: "u",
    } as never);
    expect(completed).toEqual([{ type: "subagent.completed", agentName: "", subagentId: "task-1", toolUses: 0 }]);
  });

  test("carries the spawning tool call's id on a task_notification, distinct from task_id", () => {
    const failed = mapClaudeMessage(
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        tool_use_id: "toolu_task",
        status: "failed",
        output_file: "out",
        summary: "failed",
        session_id: "claude-session-1",
        uuid: "u",
      } as never,
      inProcess(),
    );
    expect(failed).toEqual([
      { type: "subagent.errored", agentName: "", subagentId: "task-1", toolUseId: "toolu_task", message: "failed" },
    ]);
  });

  test("carries the provider's own summary as the failure cause, not the bare status", () => {
    const failed = mapClaudeMessage(
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-7",
        status: "failed",
        output_file: "out",
        summary: "Edit tool failed: string to replace not found in styles.css",
        session_id: "claude-session-1",
        uuid: "u",
      } as never,
      inProcess(),
    );
    expect(failed).toEqual([
      {
        type: "subagent.errored",
        agentName: "",
        subagentId: "task-7",
        message: "Edit tool failed: string to replace not found in styles.css",
      },
    ]);
  });

  test("falls back to the status only when the notification carried no summary", () => {
    const [event] = mapClaudeMessage(
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-8",
        status: "failed",
        output_file: "out",
        summary: "   ",
        session_id: "claude-session-1",
        uuid: "u",
      } as never,
      inProcess(),
    );
    expect(event).toEqual({ type: "subagent.errored", agentName: "", subagentId: "task-8", message: "failed" });
  });

  describe("background work that is not a subagent", () => {
    // Shapes captured from a real Claude Code 2.1.287 `-p --output-format
    // stream-json` run (fixtures/claude-background-task-events.jsonl): `task_notification`
    // carries no `task_type`, so only the matching `task_started` says what ended.
    const started = (taskId: string, taskType: string, extra: Record<string, unknown> = {}) =>
      ({
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        tool_use_id: `toolu_${taskId}`,
        description: `Background task ${taskId}`,
        is_backgrounded: true,
        task_type: taskType,
        session_id: "claude-session-1",
        uuid: "u",
        ...extra,
      }) as never;
    const notification = (taskId: string, status: string, summary: string) =>
      ({
        type: "system",
        subtype: "task_notification",
        task_id: taskId,
        tool_use_id: `toolu_${taskId}`,
        status,
        output_file: `/tmp/tasks/${taskId}.output`,
        summary,
        session_id: "claude-session-1",
        uuid: "u",
      }) as never;
    const closed = (taskId: string) => [
      { type: "subagent.completed" as const, agentName: "", subagentId: taskId, toolUseId: `toolu_${taskId}` },
    ];

    test("a background shell that exits non-zero closes its row instead of reporting a failed subagent", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("b2mfmww5h", "local_bash"), state);
      const events = mapClaudeMessage(
        notification("b2mfmww5h", "failed", 'Background command "sleep 3; exit 3" failed with exit code 3'),
        state,
      );
      expect(events).toEqual(closed("b2mfmww5h"));
    });

    test("a background shell the agent stopped closes its row instead of reporting a failed subagent", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("bp1j8jnzn", "local_bash"), state);
      expect(mapClaudeMessage(notification("bp1j8jnzn", "stopped", "Background task: sleep 600"), state)).toEqual(
        closed("bp1j8jnzn"),
      );
    });

    test("a backgrounded MCP call or monitor that fails is not a subagent failure", () => {
      for (const taskType of ["mcp_task", "monitor_mcp", "monitor_ws"]) {
        const state = createClaudeEventMapState();
        mapClaudeMessage(started("k1", taskType), state);
        expect(mapClaudeMessage(notification("k1", "failed", "boom"), state)).toEqual(closed("k1"));
      }
    });

    test("a subagent orphaned by a worker restart stays a visible failure", () => {
      // SDK: `reason: 'worker_restart'` means the resumed process found the task
      // orphaned, its work lost — not an ordinary stop.
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("a9restart", "local_agent"), state);
      // The CLI's summary on a stop is the task's description, not a cause.
      const orphaned = {
        ...(notification("a9restart", "stopped", "Background sleep task") as object),
        reason: "worker_restart",
      } as never;
      expect(mapClaudeMessage(orphaned, state)).toEqual([
        {
          type: "subagent.errored",
          agentName: "",
          subagentId: "a9restart",
          toolUseId: "toolu_a9restart",
          message: "stopped (worker_restart): Background sleep task",
        },
      ]);
      mapClaudeMessage(started("a9bare", "local_agent"), state);
      const bare = { ...(notification("a9bare", "stopped", "") as object), reason: "worker_restart" } as never;
      expect(mapClaudeMessage(bare, state)).toEqual([
        expect.objectContaining({ type: "subagent.errored", message: "stopped (worker_restart)" }),
      ]);
    });

    test("an ordinary stop carries no tool-use count, so it never reads as finishing with nothing done", () => {
      // The loop warns "finished without changing anything" on `toolUses === 0`;
      // a subagent the agent or user stopped did not finish.
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("a7usage", "local_agent"), state);
      const stopped = {
        ...(notification("a7usage", "stopped", "Background sleep task") as object),
        usage: { tool_uses: 0, total_tokens: 10, duration_ms: 5 },
      } as never;
      expect(mapClaudeMessage(stopped, state)).toEqual(closed("a7usage"));
    });

    test("a subagent the agent stopped closes its card instead of reporting a failure", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(
        started("a725d5a3afa988914", "local_agent", { subagent_type: "general-purpose", spawn_depth: 1 }),
        state,
      );
      expect(mapClaudeMessage(notification("a725d5a3afa988914", "stopped", "Background sleep task"), state)).toEqual(
        closed("a725d5a3afa988914"),
      );
    });

    test("a real subagent failure still reports its reason", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("a1", "local_agent", { subagent_type: "general-purpose" }), state);
      expect(mapClaudeMessage(notification("a1", "failed", "Edit tool failed: string not found"), state)).toEqual([
        {
          type: "subagent.errored",
          agentName: "",
          subagentId: "a1",
          toolUseId: "toolu_a1",
          message: "Edit tool failed: string not found",
        },
      ]);
    });

    test("a failure of an unknown or unregistered task type still reports as a subagent failure", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("x1", "some_future_task_type"), state);
      const [unknownType] = mapClaudeMessage(notification("x1", "failed", "it broke"), state);
      expect(unknownType).toMatchObject({ type: "subagent.errored", subagentId: "x1", message: "it broke" });

      // No task_started in this process (another CLI process registered it).
      const [unregistered] = mapClaudeMessage(notification("b-unregistered", "failed", "it broke"), state);
      expect(unregistered).toMatchObject({ type: "subagent.errored", subagentId: "b-unregistered" });
    });

    test("a stop of a task this process never saw start still reports as a failure", () => {
      const state = createClaudeEventMapState();
      const [event] = mapClaudeMessage(notification("a-unregistered", "stopped", "Background sleep task"), state);
      expect(event).toMatchObject({ type: "subagent.errored", subagentId: "a-unregistered" });
    });

    test("work an earlier process lost is marked as such when it is reported before init", async () => {
      // Real Claude Code 2.1.293 `--resume` runs after the earlier process was
      // killed mid-task (fixtures/claude-resumed-lost-task-events.jsonl): one
      // background agent, then two background shells. The CLI reports them
      // before the resumed process's own `system/init`.
      const state = createClaudeEventMapState();
      const raw = await readFile(join(import.meta.dir, "fixtures", "claude-resumed-lost-task-events.jsonl"), "utf8");
      const events = raw
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => mapClaudeMessage(JSON.parse(line), state));
      expect(events).toEqual([
        {
          type: "subagent.errored",
          agentName: "",
          subagentId: "a0708f76a9a11ae26",
          message: 'Background agent "sleepy check" didn\'t finish before the previous session ended',
          lostWithEarlierRun: true,
        },
        ...["b189qt750", "bpdvz2og8"].map((subagentId) => ({
          type: "subagent.errored" as const,
          agentName: "",
          subagentId,
          toolUseId: expect.any(String),
          message: "Orphaned by a previous Claude Code process exit and reported in an aggregate summary.",
          lostWithEarlierRun: true as const,
        })),
      ]);
      // A lost agent whose output file is gone is reported `failed`.
      expect(mapClaudeMessage(notification("lost", "failed", "x"), state)).toEqual([
        expect.objectContaining({ type: "subagent.errored", lostWithEarlierRun: true }),
      ]);
    });

    test("only an unregistered stop or failure before init is marked lost with an earlier process", () => {
      const init = { type: "system", subtype: "init", session_id: "claude-session-1", uuid: "u" } as never;
      const unmarked = (event: unknown) => expect(event).not.toHaveProperty("lostWithEarlierRun");

      const before = createClaudeEventMapState();
      const withReason = { ...(notification("a-reason", "stopped", "x") as object), reason: "worker_restart" } as never;
      expect(mapClaudeMessage(withReason, before)).toEqual([
        expect.objectContaining({ subagentId: "a-reason", lostWithEarlierRun: true }),
      ]);
      expect(mapClaudeMessage(notification("a-done", "completed", "x"), before)).toEqual([
        expect.objectContaining({ type: "subagent.completed", subagentId: "a-done" }),
      ]);
      unmarked(mapClaudeMessage(notification("a-odd", "exploded", "x"), before)[0]);

      const after = createClaudeEventMapState();
      mapClaudeMessage(init, after);
      const [late] = mapClaudeMessage(notification("a-late", "stopped", "x"), after);
      expect(late).toMatchObject({ type: "subagent.errored", subagentId: "a-late" });
      unmarked(late);
      mapClaudeMessage(started("a-own", "local_agent"), after);
      const [own] = mapClaudeMessage(notification("a-own", "failed", "x"), after);
      expect(own).toMatchObject({ type: "subagent.errored", subagentId: "a-own" });
      unmarked(own);
    });

    test("an unknown status still reports as a failure", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("b9", "local_bash"), state);
      const [event] = mapClaudeMessage(notification("b9", "exploded", ""), state);
      expect(event).toMatchObject({ type: "subagent.errored", subagentId: "b9", message: "exploded" });
    });

    test("a completed background shell is unchanged", () => {
      const state = createClaudeEventMapState();
      mapClaudeMessage(started("b4rrm7ehf", "local_bash", { is_backgrounded: false }), state);
      expect(mapClaudeMessage(notification("b4rrm7ehf", "completed", "Foreground task: sleep 8"), state)).toEqual(
        closed("b4rrm7ehf"),
      );
    });

    test("the real probe stream reports no subagent failure for shells or a stopped subagent", async () => {
      const state = createClaudeEventMapState();
      const events = [];
      const raw = await readFile(join(import.meta.dir, "fixtures", "claude-background-task-events.jsonl"), "utf8");
      for (const line of raw.split("\n").filter(Boolean)) events.push(...mapClaudeMessage(JSON.parse(line), state));
      const terminal = events.filter((e) => e.type === "subagent.completed" || e.type === "subagent.errored");
      expect(terminal.map((e) => [e.type, (e as { subagentId: string }).subagentId])).toEqual([
        ["subagent.completed", "b2mfmww5h"],
        ["subagent.completed", "b4rrm7ehf"],
        ["subagent.completed", "bp1j8jnzn"],
        ["subagent.completed", "bhc4mv07z"],
        ["subagent.completed", "a725d5a3afa988914"],
        ["subagent.completed", "b8vhk4k74"],
        ["subagent.completed", "bmid607u4"],
      ]);
    });
  });

  test("collapses a multi-line summary into one bounded transcript line", () => {
    const [event] = mapClaudeMessage({
      type: "system",
      subtype: "task_notification",
      task_id: "task-9",
      status: "failed",
      output_file: "out",
      summary: `first line\n\n   second line   \n${"x".repeat(400)}`,
      session_id: "claude-session-1",
      uuid: "u",
    } as never);
    const message = (event as { message: string }).message;
    expect(message.startsWith("first line second line ")).toBe(true);
    expect(message).not.toContain("\n");
    expect(message.length).toBe(MAX_SUBAGENT_FAILURE_CAUSE_LENGTH);
    expect(message.endsWith("…")).toBe(true);
  });

  test("preserves errored tool_result blocks", () => {
    const events = mapClaudeMessage({
      type: "user",
      session_id: "claude-session-1",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_failed", content: "tool failed", is_error: true }],
      },
      parent_tool_use_id: null,
      uuid: "u",
    } as never);

    expect(events).toEqual([
      { type: "tool_result", toolUseId: "toolu_failed", output: "tool failed", isError: true, subagentId: undefined },
    ]);
  });

  test("keeps best-effort usage and cost on non-success result events", () => {
    const events = mapClaudeMessage({
      type: "result",
      subtype: "error_during_execution",
      session_id: "claude-session-1",
      model: "claude-sonnet-4-6",
      total_cost_usd: 0.012345,
      message: "tool crashed",
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_creation_input_tokens: 10,
        cache_read_input_tokens: 40,
      },
    } as never);

    expect(events).toEqual([
      {
        type: "session.error",
        message: "tool crashed",
        recoverable: false,
        providerOrigin: true,
        model: "claude-sonnet-4-6",
        costUsd: 0.012345,
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cacheCreationInputTokens: 10,
          cacheReadInputTokens: 40,
        },
      },
    ]);
  });

  test("uses the first SDK errors[] string unchanged for execution failures", () => {
    const longSuffix = "x".repeat(3_000);
    const providerMessage = `  401 expired authentication ${longSuffix}\n  `;
    const events = mapClaudeMessage({
      type: "result",
      subtype: "error_during_execution",
      session_id: "claude-session-1",
      errors: ["   ", providerMessage, { raw: "ignored" }, "second error"],
    } as never);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "session.error",
      recoverable: false,
    });
    const message = (events[0] as Extract<(typeof events)[number], { type: "session.error" }>).message;
    expect(message).toBe(providerMessage);
    expect(message).not.toContain("second error");
  });

  test("maps a success-shaped Claude API error to its exact provider string", () => {
    const providerMessage = "  Selected model is at capacity.\nTry later.  ";
    const events = mapClaudeMessage({
      type: "result",
      subtype: "success",
      is_error: true,
      result: providerMessage,
      session_id: "claude-session-1",
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: "session.error",
        message: providerMessage,
        recoverable: true,
        providerOrigin: true,
      }),
    ]);
  });

  test("does not attribute a synthesized Claude subtype when no provider string exists", () => {
    const events = mapClaudeMessage({
      type: "result",
      subtype: "error_during_execution",
      session_id: "claude-session-1",
      errors: [],
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: "session.error",
        message: "error_during_execution",
        recoverable: false,
      }),
    ]);
    expect(events[0]).not.toHaveProperty("providerOrigin");
  });

  test("maps native max-turns exhaustion like any other result error, with no Continue pause", () => {
    const events = mapClaudeMessage({
      type: "result",
      subtype: "error_max_turns",
      session_id: "claude-session-1",
      model: "claude-opus-4-6",
      total_cost_usd: 0.25,
      usage: { input_tokens: 100, output_tokens: 20 },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: "session.error",
        message: "error_max_turns",
        model: "claude-opus-4-6",
        costUsd: 0.25,
        usage: { inputTokens: 100, outputTokens: 20 },
      }),
    ]);
  });

  test("maps the native max-budget result to a non-error terminal stop with partial usage", () => {
    const events = mapClaudeMessage({
      type: "result",
      subtype: "error_max_budget_usd",
      session_id: "claude-session-1",
      model: "claude-opus-4-8",
      total_cost_usd: 3.75,
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_creation_input_tokens: 10,
        cache_read_input_tokens: 40,
      },
    } as never);

    expect(events).toEqual([
      {
        type: "session.budget_exceeded",
        model: "claude-opus-4-8",
        costUsd: 3.75,
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cacheCreationInputTokens: 10,
          cacheReadInputTokens: 40,
        },
      },
    ]);
  });

  test("uses subagent-inclusive modelUsage totals instead of the undercounted result usage", () => {
    const events = mapClaudeMessage({
      type: "result",
      subtype: "success",
      session_id: "claude-session-1",
      total_cost_usd: 0.02,
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: {
        "claude-opus-4-8": {
          inputTokens: 100,
          outputTokens: 10,
          cacheCreationInputTokens: 20,
          cacheReadInputTokens: 30,
          costUSD: 0.02,
        },
        "claude-sonnet-4-6": {
          inputTokens: 200,
          outputTokens: 40,
          cacheCreationInputTokens: 50,
          cacheReadInputTokens: 60,
          costUSD: 0.08,
        },
      },
    } as never);

    expect(events).toEqual([
      {
        type: "session.completed",
        model: undefined,
        costUsd: 0.1,
        usage: {
          inputTokens: 300,
          outputTokens: 50,
          cacheCreationInputTokens: 70,
          cacheReadInputTokens: 90,
        },
      },
    ]);
  });

  test("falls back to result usage when modelUsage is malformed", () => {
    const events = mapClaudeMessage({
      type: "result",
      subtype: "success",
      session_id: "claude-session-1",
      total_cost_usd: 0.02,
      usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: { "claude-opus-4-8": { inputTokens: "100", costUSD: "0.02" } },
    } as never);

    expect(events[0]).toMatchObject({
      type: "session.completed",
      costUsd: 0.02,
      usage: { inputTokens: 100, outputTokens: 10 },
    });
  });

  test("never names the turn's model after Claude Code fabricates a <synthetic> message", () => {
    const assistantEvents = mapClaudeMessage({
      type: "assistant",
      parent_tool_use_id: null,
      uuid: "synthetic-notice",
      session_id: "claude-session-1",
      message: {
        id: "msg-synthetic",
        model: "<synthetic>",
        content: [{ type: "text", text: "API Error: Request was aborted." }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    } as never);
    const resultEvents = mapClaudeMessage({
      type: "result",
      subtype: "success",
      session_id: "claude-session-1",
      model: "<synthetic>",
      total_cost_usd: 0.02,
      usage: { input_tokens: 100, output_tokens: 10 },
    } as never);

    const namedModels = [...assistantEvents, ...resultEvents].flatMap((event) =>
      "model" in event && event.model !== undefined ? [event.model] : [],
    );
    expect(assistantEvents.map((event) => event.type)).toEqual(["usage.delta", "message"]);
    expect(resultEvents[0]?.type).toBe("session.completed");
    expect(namedModels).toEqual([]);
  });

  test("maps the notice Claude Code fabricates for a failed API call to the turn's error, not a reply", () => {
    const notice = "Your organization has disabled Claude subscription access for Claude Code";
    const apiErrorNotice = (error: string, content: unknown[]) =>
      mapClaudeMessage({
        type: "assistant",
        parent_tool_use_id: null,
        uuid: "api-error-notice",
        session_id: "s",
        error,
        message: { id: "msg-api-error", model: "<synthetic>", content },
      } as never);

    expect(apiErrorNotice("oauth_org_not_allowed", [{ type: "text", text: `${notice}\n` }])).toEqual([
      {
        type: "session.error",
        message: notice,
        recoverable: false,
        providerOrigin: true,
        providerAuthErrorCode: "org_access_disabled",
      },
    ]);
    expect(apiErrorNotice("rate_limit", [{ type: "text", text: "You've hit your session limit" }])).toEqual([
      {
        type: "session.error",
        message: "You've hit your session limit",
        recoverable: true,
        providerOrigin: true,
        providerAuthErrorCode: "provider_limit",
      },
    ]);
    // A notice without text still says what failed.
    expect(apiErrorNotice("billing_error", [])).toEqual([
      {
        type: "session.error",
        message: "billing_error",
        recoverable: false,
        providerOrigin: true,
        providerAuthErrorCode: "provider_limit",
      },
    ]);
    // A kind Studio does not admit by name carries no code; its prose is classified later.
    expect(apiErrorNotice("overloaded", [{ type: "text", text: "Overloaded" }])).toEqual([
      { type: "session.error", message: "Overloaded", recoverable: false, providerOrigin: true },
    ]);
  });

  test("keeps a subagent's API failure notice in that subagent's transcript", () => {
    const events = mapClaudeMessage({
      type: "assistant",
      parent_tool_use_id: "toolu_task",
      uuid: "subagent-api-error-notice",
      session_id: "s",
      error: "server_error",
      message: {
        id: "msg-subagent-api-error",
        model: "<synthetic>",
        content: [{ type: "text", text: "API Error: 500 Internal server error" }],
      },
    } as never);

    expect(events).toEqual([
      {
        type: "message",
        role: "assistant",
        text: "API Error: 500 Internal server error",
        messageId: "msg-subagent-api-error",
        subagentId: "toolu_task",
        model: undefined,
      },
      { type: "session.error", message: "server_error", recoverable: true, providerOrigin: true },
    ]);
  });

  test("reports the subscription's 5-hour and weekly usage from each rate-limit event", () => {
    const state = createClaudeEventMapState();
    const rateLimit = (info: unknown) =>
      mapClaudeMessage({ type: "rate_limit_event", rate_limit_info: info, uuid: "r", session_id: "s" } as never, state);
    expect(
      rateLimit({
        status: "allowed",
        unifiedWindows: {
          five_hour: { utilization: 0.23, resetsAt: 1_760_401_200 },
          seven_day: { utilization: 0.41, resetsAt: 1_760_900_000 },
        },
      }),
    ).toEqual([
      {
        type: "provider.usage_windows",
        windows: {
          primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_760_401_200 },
          secondary: { used_percent: 41, window_duration_mins: 10_080, resets_at: 1_760_900_000 },
        },
      },
    ]);
    // A report naming one window carries only that window; the saved snapshot keeps the other.
    expect(
      rateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.3, resetsAt: 1_760_401_200 }),
    ).toEqual([
      {
        type: "provider.usage_windows",
        windows: {
          primary: { used_percent: 30, window_duration_mins: 300, resets_at: 1_760_401_200 },
          secondary: null,
        },
      },
    ]);
    // No usable window: nothing to report.
    expect(rateLimit({ status: "allowed", unifiedWindows: { five_hour: { utilization: "high" } } })).toEqual([]);
    expect(rateLimit({ status: "rejected", resetsAt: 1_760_401_200 })).toEqual([]);
  });

  test("treats API retry and compaction system messages as provider progress", () => {
    expect(
      mapClaudeMessage({
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 5000,
        error_status: 529,
        error: "server_error",
        uuid: "u",
        session_id: "claude-session-1",
      } as never),
    ).toEqual([{ type: "progress" }]);

    expect(
      mapClaudeMessage({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 900_000, post_tokens: 120_000 },
        uuid: "u",
        session_id: "claude-session-1",
      } as never),
    ).toEqual([{ type: "progress" }]);
  });

  test("maps a model_refusal_fallback system message to a model_fallback event", () => {
    const events = mapClaudeMessage({
      type: "system",
      subtype: "model_refusal_fallback",
      trigger: "refusal",
      direction: "retry",
      original_model: "claude-fable-5",
      fallback_model: "claude-opus-4-8",
      request_id: "req_1",
      api_refusal_category: "cyber",
      api_refusal_explanation: "Declined by the safety classifier.",
      content: "Falling back to claude-opus-4-8.",
      uuid: "u",
      session_id: "claude-session-1",
    } as never);

    expect(events).toEqual([
      {
        type: "model_fallback",
        trigger: "refusal",
        direction: "retry",
        originalModel: "claude-fable-5",
        fallbackModel: "claude-opus-4-8",
        category: "cyber",
        explanation: "Declined by the safety classifier.",
      },
    ]);
  });

  test("model_fallback tolerates a missing category/explanation and an unknown direction", () => {
    const events = mapClaudeMessage({
      type: "system",
      subtype: "model_refusal_fallback",
      trigger: "refusal",
      direction: "something-new",
      original_model: "claude-fable-5",
      fallback_model: "claude-opus-4-8",
      request_id: null,
      content: "",
      uuid: "u",
      session_id: "claude-session-1",
    } as never);

    expect(events).toEqual([
      {
        type: "model_fallback",
        trigger: "refusal",
        direction: "retry",
        originalModel: "claude-fable-5",
        fallbackModel: "claude-opus-4-8",
        category: null,
        explanation: null,
      },
    ]);
  });

  test("drops a model_refusal_fallback without both model names", () => {
    expect(
      mapClaudeMessage({
        type: "system",
        subtype: "model_refusal_fallback",
        direction: "retry",
        original_model: "claude-fable-5",
        uuid: "u",
        session_id: "claude-session-1",
      } as never),
    ).toEqual([]);
  });

  test("maps a tool_use_summary message to a tool_summary event", () => {
    const events = mapClaudeMessage({
      type: "tool_use_summary",
      summary: "Read 3 files and updated the config.",
      preceding_tool_use_ids: ["toolu_1", "toolu_2"],
      uuid: "u",
      session_id: "claude-session-1",
    } as never);

    expect(events).toEqual([
      {
        type: "tool_summary",
        summary: "Read 3 files and updated the config.",
        precedingToolUseIds: ["toolu_1", "toolu_2"],
      },
    ]);
  });

  test("drops a tool_use_summary with a blank summary", () => {
    expect(
      mapClaudeMessage({
        type: "tool_use_summary",
        summary: "   ",
        preceding_tool_use_ids: [],
        uuid: "u",
        session_id: "claude-session-1",
      } as never),
    ).toEqual([]);
  });
});

async function readFixture(name: string): Promise<string[]> {
  const content = await readFile(join(import.meta.dir, "..", "__fixtures__", "raw-events", name), "utf-8");
  return content.split("\n").filter(Boolean);
}
