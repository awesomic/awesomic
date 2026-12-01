import { describe, expect, test } from "bun:test";
import { parseWorkItemPatch } from "./work-items.ts";

describe("work item input", () => {
  test("rejects malformed values", () => {
    for (const b of [
      { version: 1, title: " " },
      { version: 1, stage: "ready" },
      { title: "Task" },
      { version: 1, assignee: { kind: "agent", user_id: crypto.randomUUID() } },
    ])
      expect(() => parseWorkItemPatch(b)).toThrow();
  });
  test("a bare agent is a valid assignee: the agent is picked later in the composer", () => {
    expect(parseWorkItemPatch({ version: 1, assignee: { kind: "agent" } }).assignee).toEqual({ kind: "agent" });
    expect(parseWorkItemPatch({ version: 1, assignee: { kind: "agent", provider: "codex" } }).assignee).toEqual({
      kind: "agent",
      provider: "codex",
    });
    expect(() => parseWorkItemPatch({ version: 1, assignee: { kind: "agent", provider: "gemini" } })).toThrow();
  });
  test("preserves wire stage and nullable description", () => {
    expect(parseWorkItemPatch({ version: 2, stage: "needs_review", description: null })).toEqual({
      version: 2,
      stage: "needs_review",
      description: null,
    });
  });
});
