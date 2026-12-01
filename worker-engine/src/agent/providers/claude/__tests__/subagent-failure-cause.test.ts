/**
 * Guards the one seam that turns a Claude task notification into a cause.
 *
 * Three separate properties, because three separate things used to be wrong:
 *  1. the cause exists on the wire and must not be dropped (`summary`),
 *  2. a missing summary must stay visibly missing, not become an invented cause,
 *  3. `failureCause` must survive the worker→UI hand-copied wire mirror.
 *
 * Sibling parity: `subagent.errored` has two producers. Claude Task children
 * come through `providers/claude/event-mapper.ts` (this helper); Agent Fusion
 * children of any provider come through `agent-call/runner.ts` with their own
 * `session.error` text (covered in `loop.test.ts`). Codex, Cursor and OpenCode
 * adapters have no task-notification concept, so they cannot emit this event
 * themselves — this suite asserts that, so a sibling that later grows the same
 * shape fails here instead of silently reintroducing a bare "errored".
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_SUBAGENT_FAILURE_CAUSE_LENGTH,
  subagentFailureMessage,
} from "@/agent/providers/claude/subagent-failure-cause.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");
const REPO_ROOT = join(WORKER_ROOT, "..");

describe("subagentFailureMessage", () => {
  test("prefers the provider's summary over the bare status", () => {
    expect(subagentFailureMessage("failed", "Bash tool: zip: command not found")).toBe(
      "Bash tool: zip: command not found",
    );
  });

  test("keeps the status when the summary carries nothing", () => {
    expect(subagentFailureMessage("failed", "")).toBe("failed");
    expect(subagentFailureMessage("stopped", "   \n  ")).toBe("stopped");
    expect(subagentFailureMessage("failed", undefined)).toBe("failed");
    expect(subagentFailureMessage("failed", null)).toBe("failed");
  });

  test("never invents a cause when both inputs are unusable", () => {
    expect(subagentFailureMessage(undefined, undefined)).toBe("errored");
    expect(subagentFailureMessage("", "")).toBe("errored");
    expect(subagentFailureMessage(42, { summary: "nope" })).toBe("errored");
  });

  test("collapses whitespace so a child summary stays one transcript line", () => {
    expect(subagentFailureMessage("failed", "line one\n\n\tline two   ")).toBe("line one line two");
  });

  test("bounds the cause at the boundary, not at a consumer", () => {
    const message = subagentFailureMessage("failed", "y".repeat(1000));
    expect(message.length).toBe(MAX_SUBAGENT_FAILURE_CAUSE_LENGTH);
    expect(message.endsWith("…")).toBe(true);
  });
});

describe("subagent.errored producers", () => {
  test("no sibling adapter emits subagent.errored", () => {
    for (const sibling of [
      "codex",
      "opencode",
    ]) {
      const dir = join(WORKER_ROOT, "src", "agent", "providers", sibling);
      const sources = readdirSync(dir).filter((name) => name.endsWith(".ts"));
      expect(sources).toContain("event-mapper.ts");
      for (const name of sources) {
        expect(readFileSync(join(dir, name), "utf8")).not.toContain("subagent.errored");
      }
    }
  });
});

describe("failureCause wire parity", () => {
  test("the UI valibot mirror accepts the field the worker now sends", () => {
    const worker = readFileSync(join(WORKER_ROOT, "src", "shared", "types", "events.ts"), "utf8");
    const ui = readFileSync(join(REPO_ROOT, "ui", "src", "api", "agent-session.ts"), "utf8");
    expect(worker).toContain("failureCause?: string;");
    expect(ui).toContain("failureCause: v.optional(v.string())");
  });
});
