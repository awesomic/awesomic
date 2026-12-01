import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "@/api/agent-session";
import {
  groupAgentTranscript,
  nextActivityGroupOpen,
  shouldAutoOpenActivityGroup,
  shouldFoldFinishedActivityGroup,
} from "../agent-transcript-groups";

function env(
  seq: number,
  type: AgentEventEnvelope["messageType"],
  content: AgentEventPayload,
  parentId: string | null = null,
  subagentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: type === "tool_result" ? "tool" : type === "message" ? "assistant" : "system",
    messageType: type,
    content,
    parentId,
    subagentId,
    createdAt: `2026-05-28T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

describe("groupAgentTranscript", () => {
  test("keeps user and assistant messages visible while grouping prior tool activity", () => {
    const rows = groupAgentTranscript([
      env(1, "message", { type: "message", role: "user", text: "Build it" }),
      env(2, "thinking", { type: "thinking", text: "Planning" }),
      env(3, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(4, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-3"),
      env(5, "message", { type: "message", role: "assistant", text: "Done" }),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(["envelope", "envelope", "activity", "envelope"]);
    expect(rows[1]).toMatchObject({ kind: "envelope", envelope: { id: "env-2" } });
    expect(rows[2]).toMatchObject({
      kind: "activity",
      summary: {
        toolCount: 1,
        errorCount: 0,
        pendingToolCount: 0,
        label: "1 step",
      },
    });
  });

  test("renders thinking as standalone narration between tool groups", () => {
    const rows = groupAgentTranscript([
      env(1, "thinking", { type: "thinking", text: "I should inspect the files first." }),
      env(2, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }),
      env(3, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-2"),
      env(4, "thinking", { type: "thinking", text: "The file confirms the shape." }),
      env(5, "message", { type: "message", role: "assistant", text: "Done" }),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(["envelope", "activity", "envelope", "envelope"]);
    expect(rows[0]).toMatchObject({ kind: "envelope", envelope: { id: "env-1" } });
    expect(rows[1]).toMatchObject({ kind: "activity", summary: { label: "1 step" } });
    expect(rows[2]).toMatchObject({ kind: "envelope", envelope: { id: "env-4" } });
    expect(rows[3]).toMatchObject({ kind: "envelope", envelope: { id: "env-5" } });
  });

  test("marks running activity when a tool call has no matching result yet", () => {
    const rows = groupAgentTranscript([
      env(1, "message", { type: "message", role: "user", text: "Check it" }),
      env(2, "tool_use", { type: "tool_use", toolName: "Bash", toolUseId: "tool-1", input: { command: "bun test" } }),
    ]);

    expect(rows[1]).toMatchObject({
      kind: "activity",
      summary: {
        pendingToolCount: 1,
        hasPendingTool: true,
        label: "1 step",
      },
    });
  });

  test("keeps the activity row id stable while a live group grows", () => {
    const firstRows = groupAgentTranscript([
      env(1, "message", { type: "message", role: "user", text: "Check it" }),
      env(2, "tool_use", { type: "tool_use", toolName: "Bash", toolUseId: "tool-1", input: { command: "bun test" } }),
    ]);
    const nextRows = groupAgentTranscript([
      env(1, "message", { type: "message", role: "user", text: "Check it" }),
      env(2, "tool_use", { type: "tool_use", toolName: "Bash", toolUseId: "tool-1", input: { command: "bun test" } }),
      env(3, "tool_result", { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "env-2"),
    ]);

    expect(firstRows[1]).toMatchObject({ kind: "activity", id: "activity-env-2" });
    expect(nextRows[1]).toMatchObject({ kind: "activity", id: "activity-env-2" });
  });

  test("groups child agent messages into behind-the-scenes activity", () => {
    const rows = groupAgentTranscript([
      env(1, "message", { type: "message", role: "user", text: "@codex @claude review" }),
      env(2, "message", { type: "message", role: "assistant", text: "Codex notes", model: "gpt-5.5" }, null, "codex-a"),
      env(
        3,
        "message",
        { type: "message", role: "assistant", text: "Claude notes", model: "claude-opus-4-8" },
        null,
        "claude-a",
      ),
      env(4, "message", { type: "message", role: "assistant", text: "Final answer" }),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(["envelope", "activity", "envelope"]);
    expect(rows[1]).toMatchObject({ kind: "activity", id: "activity-env-2" });
  });

  test("folds child agent reasoning into attributed behind-the-scenes activity", () => {
    const rows = groupAgentTranscript([
      env(1, "message", { type: "message", role: "user", text: "@codex review" }),
      env(2, "thinking", { type: "thinking", text: "Child reasoning" }, null, "codex-a"),
      env(3, "message", { type: "message", role: "assistant", text: "Codex notes", model: "gpt-5.5" }, null, "codex-a"),
      env(4, "message", { type: "message", role: "assistant", text: "Final answer" }),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(["envelope", "activity", "envelope"]);
    expect(rows[1]).toMatchObject({ kind: "activity", id: "activity-env-2" });
  });

  test("keeps root turn errors as standalone transcript rows", () => {
    const rows = groupAgentTranscript([
      env(1, "error", { type: "error", message: "user cancelled MCP tool call", recoverable: true }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "envelope", envelope: { id: "env-1" } });
  });

  test("keeps subagent errors inside behind-the-scenes activity", () => {
    const rows = groupAgentTranscript([
      env(1, "error", { type: "error", message: "child failed", recoverable: true }, null, "child-1"),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "activity", summary: { errorCount: 1, label: "1 notice" } });
  });

  test("a stopped sub-agent is not counted as an error; a failed one is", () => {
    const subAgent = (seq: number, failureCause: string) =>
      env(
        seq,
        "sub_agent",
        { type: "sub_agent", kind: "errored", agentName: "Codex", subagentId: `child-${seq}`, failureCause },
        null,
        `child-${seq}`,
      );
    const stopped = groupAgentTranscript([subAgent(1, "Stopped")]);
    expect(stopped[0]).toMatchObject({ kind: "activity", summary: { errorCount: 0, hasError: false } });
    const failed = groupAgentTranscript([subAgent(1, "quota exceeded")]);
    expect(failed[0]).toMatchObject({ kind: "activity", summary: { errorCount: 1, hasError: true } });
  });

  test("auto-opens only pending activity or the live transcript tail", () => {
    expect(
      shouldAutoOpenActivityGroup({
        rowIndex: 1,
        rowCount: 3,
        summary: { hasPendingTool: false },
        isRunTerminal: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenActivityGroup({
        rowIndex: 2,
        rowCount: 3,
        summary: { hasPendingTool: false },
        isRunTerminal: false,
      }),
    ).toBe(true);

    expect(
      shouldAutoOpenActivityGroup({
        rowIndex: 1,
        rowCount: 3,
        summary: { hasPendingTool: true },
        isRunTerminal: false,
      }),
    ).toBe(true);

    expect(
      shouldAutoOpenActivityGroup({
        rowIndex: 2,
        rowCount: 3,
        summary: { hasPendingTool: false },
        isRunTerminal: true,
      }),
    ).toBe(false);
  });
});

describe("nextActivityGroupOpen", () => {
  test("opens an untouched group that starts running again", () => {
    expect(nextActivityGroupOpen({ open: false, userToggled: false, wasAutoOpen: false, autoOpen: true })).toBe(true);
  });

  test("never collapses a group the user is looking at when it stops being the live tail", () => {
    expect(nextActivityGroupOpen({ open: true, userToggled: false, wasAutoOpen: true, autoOpen: false })).toBe(true);
  });

  test("keeps the user's own toggle over any later auto state", () => {
    expect(nextActivityGroupOpen({ open: false, userToggled: true, wasAutoOpen: false, autoOpen: true })).toBe(false);
    expect(nextActivityGroupOpen({ open: true, userToggled: true, wasAutoOpen: true, autoOpen: false })).toBe(true);
  });

  test("leaves a closed group closed while its auto state is unchanged", () => {
    expect(nextActivityGroupOpen({ open: false, userToggled: false, wasAutoOpen: true, autoOpen: true })).toBe(false);
  });
});

describe("shouldFoldFinishedActivityGroup", () => {
  const finished = { open: true, userToggled: false, autoOpen: false };

  test("folds a finished group once it sits entirely above the reader's view", () => {
    expect(shouldFoldFinishedActivityGroup({ ...finished, groupBottom: 100, viewTop: 100 })).toBe(true);
  });

  test("leaves a finished group alone while any of it is still on screen", () => {
    expect(shouldFoldFinishedActivityGroup({ ...finished, groupBottom: 101, viewTop: 100 })).toBe(false);
  });

  test("never folds a running group, one the user toggled, or one already shut", () => {
    const above = { groupBottom: 0, viewTop: 100 };
    expect(shouldFoldFinishedActivityGroup({ ...finished, ...above, autoOpen: true })).toBe(false);
    expect(shouldFoldFinishedActivityGroup({ ...finished, ...above, userToggled: true })).toBe(false);
    expect(shouldFoldFinishedActivityGroup({ ...finished, ...above, open: false })).toBe(false);
  });
});

describe("groupAgentTranscript page-result promotion", () => {
  const fileWrite = (path: string, deletedAt: string | null = null): AgentEventPayload => ({
    type: "file_write",
    path,
    size: 100,
    mimeType: "text/html",
    deletedAt,
  });

  test("promotes an html page write out of the activity group as a standalone row", () => {
    const rows = groupAgentTranscript([
      env(1, "tool_use", { type: "tool_use", toolName: "Write", toolUseId: "t1", input: {} }),
      env(2, "file_write", fileWrite("index.html")),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["activity", "envelope"]);
    expect(rows[1]).toMatchObject({ kind: "envelope", envelope: { id: "env-2" } });
  });

  test("keeps non-page files (css) inside the activity group", () => {
    const rows = groupAgentTranscript([
      env(1, "file_write", { type: "file_write", path: "styles.css", size: 50, mimeType: "text/css", deletedAt: null }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["activity"]);
  });

  test("promotes only the latest write per html path", () => {
    const rows = groupAgentTranscript([
      env(1, "file_write", fileWrite("index.html")),
      env(2, "file_write", fileWrite("index.html")),
    ]);
    const promoted = rows.filter((r) => r.kind === "envelope");
    expect(promoted).toHaveLength(1);
    expect(promoted[0]).toMatchObject({ kind: "envelope", envelope: { id: "env-2" } });
  });

  test("does not promote a deleted html write", () => {
    const rows = groupAgentTranscript([env(1, "file_write", fileWrite("index.html", "2026-05-28T12:00:00.000Z"))]);
    expect(rows.map((r) => r.kind)).toEqual(["activity"]);
  });
});
