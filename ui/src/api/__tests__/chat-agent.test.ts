import { expect, test } from "bun:test";
import { acceptRunSummary } from "../chat-agent";
import type { RunSummary } from "../chat-v1-types";

const summary: RunSummary = {
  taskId: "chat-a",
  status: "working",
  cause: null,
  steps: 1,
  agent: { provider: "claude", model: "opus" },
  pendingQuestions: 0,
  turnAuthorId: null,
  forYou: false,
  startedAt: "2026-10-28T00:00:00Z",
  settledAt: null,
  rev: 3,
};
test("slower HTTP reads and duplicate hints cannot regress a newer summary", () => {
  expect(acceptRunSummary(summary, { ...summary, rev: 2, status: "done" })).toBe(summary);
  expect(acceptRunSummary(summary, { ...summary, rev: 3, status: "done" })).toBe(summary);
  const newer = { ...summary, rev: 4 };
  expect(acceptRunSummary(summary, newer)).toBe(newer);
});
test("first summary and another chat are accepted regardless of unrelated revision", () => {
  expect(acceptRunSummary(null, summary)).toBe(summary);
  const other = { ...summary, taskId: "chat-b", rev: 1 };
  expect(acceptRunSummary(summary, other)).toBe(other);
});
