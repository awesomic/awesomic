import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isFailedToolResult,
  isStoppedSubAgent,
  isStoppedToolResult,
  SUB_AGENT_STOPPED_CAUSE,
  subAgentStatusText,
  TOOL_STOPPED_OUTPUT,
} from "../sub-agent-status";

describe("sub-agent status text", () => {
  test("a stopped sub-agent reads as a neutral 'stopped' with no cause", () => {
    const stopped = { kind: "errored" as const, failureCause: SUB_AGENT_STOPPED_CAUSE };
    expect(isStoppedSubAgent(stopped)).toBe(true);
    expect(subAgentStatusText(stopped)).toEqual({ verb: "stopped", cause: null });
  });

  test("a real failure keeps 'errored' and its cause; other kinds read as they are", () => {
    expect(subAgentStatusText({ kind: "errored", failureCause: "quota exceeded" })).toEqual({
      verb: "errored",
      cause: "quota exceeded",
    });
    expect(isStoppedSubAgent({ kind: "errored", failureCause: "quota exceeded" })).toBe(false);
    expect(subAgentStatusText({ kind: "completed" })).toEqual({ verb: "completed", cause: null });
    expect(subAgentStatusText({ kind: "started" })).toEqual({ verb: "started", cause: null });
    // A "Stopped" cause only means a stop on a terminal errored event.
    expect(isStoppedSubAgent({ kind: "completed", failureCause: SUB_AGENT_STOPPED_CAUSE })).toBe(false);
  });

  test("the stopped cause is the exact string the worker sends", () => {
    const runner = readFileSync(
      join(import.meta.dir, "../../../../worker-engine/src/agent/agent-call/runner.ts"),
      "utf8",
    );
    expect(runner).toContain(`export const CHILD_STOPPED_MESSAGE = "${SUB_AGENT_STOPPED_CAUSE}";`);
  });
});

describe("stopped tool results", () => {
  test("the user's Stop is not a failure; other errors are", () => {
    expect(isStoppedToolResult({ isError: true, output: TOOL_STOPPED_OUTPUT })).toBe(true);
    expect(isFailedToolResult({ isError: true, output: TOOL_STOPPED_OUTPUT })).toBe(false);
    expect(isFailedToolResult({ isError: true, output: "boom" })).toBe(true);
    expect(isStoppedToolResult({ isError: false, output: TOOL_STOPPED_OUTPUT })).toBe(false);
  });

  test("the stopped tool output is the exact string the worker sends", () => {
    const source = readFileSync(
      join(import.meta.dir, "../../../../worker-engine/src/agent/turn-unfinished-tools.ts"),
      "utf8",
    );
    expect(source).toContain(`export const TOOL_STOPPED_RESULT = "${TOOL_STOPPED_OUTPUT}";`);
  });
});
