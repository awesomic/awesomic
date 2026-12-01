import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { mapCodexJsonEvent } from "../event-mapper.ts";

describe("mapCodexJsonEvent", () => {
  test("keeps the next-turn question result recognisable from Codex's MCP wrapper", () => {
    const item = {
      id: "question-1",
      type: "mcp_tool_call",
      server: SOMIC_QUESTION_MCP_SERVER,
      tool: SOMIC_QUESTION_TOOL_NAME,
      arguments: {},
      result: { content: [{ type: "text", text: QUESTION_NEXT_TURN_TOOL_RESULT }] },
      status: "completed",
    };
    const events = [
      ...mapCodexJsonEvent({ type: "item.started", item }),
      ...mapCodexJsonEvent({ type: "item.completed", item }),
    ];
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

  test("maps raw SDK JSONL fixture to normalized events", async () => {
    const raw = await readFixture("basic.jsonl");
    const events = raw.flatMap((line) => mapCodexJsonEvent(JSON.parse(line)));

    expect(events.map((event) => event.type)).toEqual([
      "session.started",
      "tool_use",
      "tool_result",
      "thinking",
      "message",
      "file_write",
      "session.completed",
    ]);
    expect(events[0]).toEqual({ type: "session.started", provider: "codex", providerSessionId: "codex-thread-1" });
    expect(events.find((event) => event.type === "tool_use")).toEqual({
      type: "tool_use",
      toolName: "mcp__browser__screenshot",
      toolUseId: "mcp-1",
      input: { url: "http://localhost" },
    });
    expect(events.find((event) => event.type === "session.completed")).toEqual({
      type: "session.completed",
      model: "gpt-5-codex",
      usage: { inputTokens: 8, outputTokens: 5, cacheReadInputTokens: 2, reasoningTokens: 1 },
    });
  });

  test("attaches configured model to completed agent_message items", () => {
    expect(
      mapCodexJsonEvent(
        {
          type: "item.completed",
          item: { type: "agent_message", text: "Done." },
        },
        { model: "gpt-5.3-codex" },
      ),
    ).toEqual([{ type: "message", role: "assistant", text: "Done.", model: "gpt-5.3-codex" }]);
  });

  test("maps completed Codex ErrorItems to non-fatal provider notices", () => {
    const item = {
      type: "error",
      message: "Model metadata for `gpt-5.6-sol` not found. Defaulting to fallback metadata.",
    };

    expect(mapCodexJsonEvent({ type: "item.started", item }, { model: "gpt-5.6-sol" })).toEqual([]);
    expect(mapCodexJsonEvent({ type: "item.updated", item }, { model: "gpt-5.6-sol" })).toEqual([]);
    expect(mapCodexJsonEvent({ type: "item.completed", item }, { model: "gpt-5.6-sol" })).toEqual([
      {
        type: "provider.notice",
        provider: "codex",
        message: "Model metadata for `gpt-5.6-sol` not found. Defaulting to fallback metadata.",
        model: "gpt-5.6-sol",
      },
    ]);
  });

  test("keeps terminal Codex failures as session errors", () => {
    expect(mapCodexJsonEvent({ type: "turn.failed", error: { message: "turn failed" } })).toHaveLength(1);
    expect(mapCodexJsonEvent({ type: "turn.failed", error: { message: "turn failed" } })[0]).toMatchObject({
      type: "session.error",
      message: "turn failed",
      recoverable: false,
    });
    expect(mapCodexJsonEvent({ type: "error", message: "stream failed" })).toEqual([
      { type: "session.error", message: "stream failed", recoverable: false, providerOrigin: true },
    ]);

    const fallback = mapCodexJsonEvent({ type: "turn.failed", error: { code: "unknown" } });
    expect(fallback).toMatchObject([{ type: "session.error", message: "Codex turn failed", recoverable: false }]);
    expect(fallback[0]).not.toHaveProperty("providerOrigin");
  });

  // Live capture, codex-cli 0.162.0 against a proxy that sends one byte then goes
  // silent (`stream_idle_timeout_ms=3000`, `stream_max_retries=2`):
  //   {"type":"error","message":"Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)"}
  //   {"type":"error","message":"Reconnecting... 2/2 (stream disconnected before completion: idle timeout waiting for SSE)"}
  //   {"type":"error","message":"stream disconnected before completion: idle timeout waiting for SSE"}
  //   {"type":"turn.failed","error":{"message":"stream disconnected before completion: idle timeout waiting for SSE"}}
  // Only the first two are retries — the CLI reporting it is still working. They
  // used to map to a terminal `session.error`, which ends the turn and disarms
  // Studio's no-progress check for the rest of it (agent/loop.ts).
  test("maps Codex stream retries to non-fatal provider notices", () => {
    expect(
      mapCodexJsonEvent(
        {
          type: "error",
          message: "Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)",
        },
        { model: "gpt-5.3-codex" },
      ),
    ).toEqual([
      {
        type: "provider.notice",
        provider: "codex",
        message: "Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)",
        model: "gpt-5.3-codex",
      },
    ]);

    // The CLI's other retry wording, from the same binary's strings.
    expect(mapCodexJsonEvent({ type: "error", message: "Reconnecting... waiting for network" })).toEqual([
      { type: "provider.notice", provider: "codex", message: "Reconnecting... waiting for network" },
    ]);
  });

  test("keeps the Codex give-up after the last retry terminal", () => {
    // Same capture, the line right after `Reconnecting... 2/2`: retries are spent
    // and this one really is the end of the turn.
    expect(
      mapCodexJsonEvent({
        type: "error",
        message: "stream disconnected before completion: idle timeout waiting for SSE",
      }),
    ).toEqual([
      {
        type: "session.error",
        message: "stream disconnected before completion: idle timeout waiting for SSE",
        recoverable: false,
        providerOrigin: true,
      },
    ]);
    // A failure that merely mentions reconnecting is not a retry notice: the
    // guard admits the CLI's own prefix only, so anything new fails closed.
    expect(mapCodexJsonEvent({ type: "error", message: "giving up after reconnecting 10 times" })[0]?.type).toBe(
      "session.error",
    );
    expect(mapCodexJsonEvent({ type: "turn.failed", error: { message: "Reconnecting... 1/2" } })[0]?.type).toBe(
      "session.error",
    );
  });

  // Production 2026-10-14..16, verbatim on 19 abandoned chats.
  test("names the model-at-capacity answer provider_capacity, on both terminal shapes", () => {
    const capacity = "Selected model is at capacity. Please try a different model.";
    expect(
      mapCodexJsonEvent({ type: "turn.failed", error: { message: capacity } }, { model: "gpt-5.6-terra" }),
    ).toMatchObject([
      {
        type: "session.error",
        message: capacity,
        recoverable: false,
        providerOrigin: true,
        causeCode: "provider_capacity",
        model: "gpt-5.6-terra",
      },
    ]);
    expect(mapCodexJsonEvent({ type: "error", message: capacity })).toEqual([
      {
        type: "session.error",
        message: capacity,
        recoverable: false,
        providerOrigin: true,
        causeCode: "provider_capacity",
      },
    ]);
    // Same words, other casing and surrounding whitespace.
    expect(mapCodexJsonEvent({ type: "error", message: "  selected model is AT CAPACITY.\n" })[0]).toMatchObject({
      causeCode: "provider_capacity",
    });
  });

  test("every other Codex failure stays fatal, with no resumable cause", () => {
    for (const message of [
      "turn failed",
      "stream disconnected before completion: idle timeout waiting for SSE",
      "unexpected status 429 Too Many Requests: Rate limit reached",
      // A capacity phrase inside a longer error is not the CLI's own answer.
      "request failed: Selected model is at capacity",
      "Selected model is unavailable",
    ]) {
      for (const raw of [
        { type: "turn.failed", error: { message } },
        { type: "error", message },
      ]) {
        const [event] = mapCodexJsonEvent(raw);
        expect(event).toMatchObject({ type: "session.error", recoverable: false });
        expect(event).not.toHaveProperty("causeCode");
      }
    }
    expect(mapCodexJsonEvent({ type: "turn.failed", error: { code: "unknown" } })[0]).not.toHaveProperty("causeCode");
  });

  test("preserves Studio Plan MCP tool names from Codex events", () => {
    expect(
      mapCodexJsonEvent({
        type: "item.started",
        item: {
          id: "call_plan_1",
          type: "mcp_tool_call",
          server: "studio_plan",
          tool: "plan_create",
          arguments: { subject: "Inspect runtime wiring" },
        },
      }),
    ).toEqual([
      {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "call_plan_1",
        input: { subject: "Inspect runtime wiring" },
      },
    ]);

    expect(
      mapCodexJsonEvent({
        type: "item.completed",
        item: {
          id: "call_plan_1",
          type: "mcp_tool_call",
          server: "studio_plan",
          tool: "plan_create",
          result: { task_id: "1", status: "pending" },
          status: "completed",
        },
      }),
    ).toEqual([
      { type: "tool_result", toolUseId: "call_plan_1", output: { task_id: "1", status: "pending" }, isError: false },
    ]);
  });

  test("uses configured model as fallback when Codex event omits model", () => {
    expect(
      mapCodexJsonEvent(
        { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } },
        { model: "gpt-5.3-codex" },
      ),
    ).toEqual([
      {
        type: "session.completed",
        model: "gpt-5.3-codex",
        usage: { inputTokens: 6, outputTokens: 3, cacheReadInputTokens: 4, reasoningTokens: undefined },
      },
    ]);
  });

  test("usage billing contract: input_tokens is total (cache read/write ⊆ it); output includes reasoning", () => {
    // Pins the OpenAI/Codex subset semantics verified against prod gpt-5.5 data
    // (see mapUsage header). input_tokens=100 total, of which 70 cached → 30
    // read-cached and 5 newly cache-written → 25 uncached billed at the full
    // rate, with each cache class billed at its own rate. output_tokens=20 already
    // includes the 8 reasoning tokens, so reasoning is NOT a separate billable
    // amount — it is surfaced for observability only.
    expect(
      mapCodexJsonEvent(
        {
          type: "turn.completed",
          usage: {
            input_tokens: 100,
            cached_input_tokens: 70,
            cache_write_input_tokens: 5,
            output_tokens: 20,
            reasoning_output_tokens: 8,
          },
        },
        { model: "gpt-5.5" },
      ),
    ).toEqual([
      {
        type: "session.completed",
        model: "gpt-5.5",
        usage: {
          inputTokens: 25,
          outputTokens: 20,
          cacheCreationInputTokens: 5,
          cacheReadInputTokens: 70,
          reasoningTokens: 8,
        },
      },
    ]);
  });

  test("accepts the legacy cache-creation field while SDK 0.153.4 rolls out", () => {
    const events = mapCodexJsonEvent(
      {
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 },
      },
      { model: "gpt-6-astra" },
    );
    expect(events[0]).toMatchObject({
      usage: { inputTokens: 5, cacheCreationInputTokens: 2, cacheReadInputTokens: 3 },
    });
  });

  test("prefers SDK 0.153.4 cache-write usage when both field names are present", () => {
    const events = mapCodexJsonEvent(
      {
        type: "turn.completed",
        usage: {
          input_tokens: 20,
          cached_input_tokens: 4,
          cache_write_input_tokens: 6,
          cache_creation_input_tokens: 2,
          output_tokens: 1,
        },
      },
      { model: "gpt-6-astra" },
    );
    expect(events[0]).toMatchObject({
      usage: { inputTokens: 10, cacheCreationInputTokens: 6, cacheReadInputTokens: 4 },
    });
  });

  test("clamps to 0 if cached somehow exceeds input_tokens (defensive — shouldn't happen with subset semantics)", () => {
    const events = mapCodexJsonEvent(
      { type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 9, output_tokens: 2 } },
      { model: "gpt-5.5" },
    );
    expect(events[0]).toMatchObject({ usage: { inputTokens: 0, cacheReadInputTokens: 9 } });
  });

  test("keeps best-effort usage and cost on failed turns", () => {
    expect(
      mapCodexJsonEvent(
        {
          type: "turn.failed",
          model: "gpt-5-codex",
          message: "interrupted",
          total_cost_usd: 0.000123,
          usage: {
            input_tokens: 100,
            cached_input_tokens: 25,
            output_tokens: 10,
            reasoning_output_tokens: 4,
          },
        },
        { model: "gpt-5.3-codex" },
      ),
    ).toEqual([
      {
        type: "session.error",
        message: "interrupted",
        recoverable: false,
        providerOrigin: true,
        model: "gpt-5-codex",
        costUsd: 0.000123,
        usage: { inputTokens: 75, outputTokens: 10, cacheReadInputTokens: 25, reasoningTokens: 4 },
      },
    ]);
  });

  test("marks cancelled Codex tool completions as error results", () => {
    const statuses = ["failed", "cancelled", "canceled", "timed_out", "timeout", "expired"];

    for (const status of statuses) {
      expect(
        mapCodexJsonEvent({
          type: "item.completed",
          item: {
            type: "mcp_tool_call",
            id: `mcp-${status}`,
            server: "deploy",
            tool: "deploy_preview",
            status,
            result: { message: "user cancelled MCP tool call" },
          },
        }),
      ).toEqual([
        {
          type: "tool_result",
          toolUseId: `mcp-${status}`,
          output: { message: "user cancelled MCP tool call" },
          isError: true,
        },
      ]);

      expect(
        mapCodexJsonEvent({
          type: "item.completed",
          item: {
            type: "command_execution",
            id: `cmd-${status}`,
            command: "/bin/sh -c pwd",
            status,
            aggregated_output: "",
          },
        }),
      ).toEqual([
        {
          type: "tool_result",
          toolUseId: `cmd-${status}`,
          output: `Command ${status} without an exit code`,
          isError: true,
        },
      ]);
    }
  });

  // Real `codex exec --json` records (codex-cli 0.160.0, the pinned version),
  // captured locally on 2026-10-30. Production stored the first one as
  // `{"output":"","isError":true}`: a failure with no reason at all.
  test("keeps the exit code of a failed shell command, with or without output", () => {
    const completed = (item: Record<string, unknown>) =>
      mapCodexJsonEvent({ type: "item.completed", item: { type: "command_execution", ...item } });

    expect(
      completed({
        id: "item_1",
        command: "/bin/bash -lc 'rg -q zzz_nomatch /etc/hostname'",
        aggregated_output: "",
        exit_code: 1,
        status: "failed",
      }),
    ).toEqual([{ type: "tool_result", toolUseId: "item_1", output: "Exit code 1", isError: true }]);

    expect(
      completed({
        id: "item_2",
        command: "/bin/bash -lc 'ls /definitely/missing/path'",
        aggregated_output: "ls: cannot access '/definitely/missing/path': No such file or directory\n",
        exit_code: 2,
        status: "failed",
      }),
    ).toEqual([
      {
        type: "tool_result",
        toolUseId: "item_2",
        output: "Exit code 2\nls: cannot access '/definitely/missing/path': No such file or directory\n",
        isError: true,
      },
    ]);

    // A successful command's output is stored exactly as Codex reported it.
    expect(
      completed({
        id: "item_3",
        command: "/bin/bash -lc pwd",
        aggregated_output: "",
        exit_code: 0,
        status: "completed",
      }),
    ).toEqual([{ type: "tool_result", toolUseId: "item_3", output: "", isError: false }]);
  });

  test("normalizes file_change paths to workspace-relative paths and drops escaped paths", () => {
    const cwd = makeWorkspaceSync();
    const events = mapCodexJsonEvent(
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [
            { path: join(cwd, "pages", "about.html") },
            { path: "slides/slide-01/index.html" },
            { path: join(import.meta.dir, "outside.html") },
            { path: "../outside.html" },
            { path: ".codex-home/log.json" },
          ],
        },
      },
      { cwdPath: cwd },
    );

    expect(events).toEqual([
      { type: "file_write", path: "pages/about.html", size: 5, mimeType: "text/html", deletedAt: null },
      {
        type: "file_write",
        path: "slides/slide-01/index.html",
        size: 5,
        mimeType: "text/html",
        deletedAt: null,
      },
    ]);
  });

  test("drops completed file_change add events when the workspace file is missing", () => {
    const cwd = makeWorkspaceSync();
    const events = mapCodexJsonEvent(
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [{ path: "images/missing.svg", kind: "add" }],
        },
      },
      { cwdPath: cwd },
    );

    expect(events).toEqual([]);
  });

  test("keeps a sandbox file_change add the worker host cannot see", () => {
    const events = mapCodexJsonEvent(
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [{ path: "/vercel/sandbox/artifacts/projects/p/index.html", kind: "add" }],
        },
      },
      { cwdPath: "/vercel/sandbox/artifacts/projects/p", statOnHost: false },
    );

    expect(events).toEqual([
      { type: "file_write", path: "index.html", size: 0, mimeType: "text/html", deletedAt: null },
    ]);
  });

  test("keeps deleted file_change events when the workspace file is gone", () => {
    const cwd = makeWorkspaceSync();
    const events = mapCodexJsonEvent(
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [{ path: "images/old.svg", kind: "delete" }],
        },
      },
      { cwdPath: cwd },
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "file_write",
      path: "images/old.svg",
      size: 0,
      mimeType: "image/svg+xml",
    });
    expect(typeof (events[0]?.type === "file_write" ? events[0].deletedAt : null)).toBe("string");
  });

  test("file_change event with report.md produces mimeType text/markdown", () => {
    const events = mapCodexJsonEvent(
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [{ path: "report.md" }],
        },
      },
      {},
    );

    expect(events).toEqual([
      { type: "file_write", path: "report.md", size: 0, mimeType: "text/markdown", deletedAt: null },
    ]);
  });
});

async function readFixture(name: string): Promise<string[]> {
  const content = await readFile(join(import.meta.dir, "..", "__fixtures__", "raw-events", name), "utf-8");
  return content.split("\n").filter(Boolean);
}

function makeWorkspaceSync(): string {
  const cwd = mkdtempSync(join(tmpdir(), "somic-codex-events-"));
  mkdirSync(join(cwd, "pages"), { recursive: true });
  mkdirSync(join(cwd, "slides", "slide-01"), { recursive: true });
  writeFileSync(join(cwd, "pages", "about.html"), "about");
  writeFileSync(join(cwd, "slides", "slide-01", "index.html"), "slide");
  return cwd;
}
