import { expect, test } from "bun:test";
import type { RunSummary } from "../../api/chat-v1-types";
import { newerSummary, runCardDetail } from "./run-card-model";

const summary: RunSummary = {
  taskId: "t",
  status: "needs_input",
  cause: null,
  steps: 4,
  agent: { provider: "claude", model: "opus" },
  pendingQuestions: 2,
  turnAuthorId: "u",
  forYou: true,
  startedAt: "2026-01-01T00:00:00Z",
  settledAt: null,
  rev: 2,
};
test("needs input distinguishes author and other readers", () => {
  expect(runCardDetail(summary)).toBe("Needs you · 2 questions");
  expect(runCardDetail({ ...summary, forYou: false })).toBe("Waiting for answers · 2 questions");
});
test("four states and stops have specific detail", () => {
  expect(runCardDetail({ ...summary, status: "working" })).toBe("Working");
  expect(runCardDetail({ ...summary, status: "done", cause: "user_stop" })).toBe("Stopped");
  expect(runCardDetail({ ...summary, status: "done" })).toBe("Done");
  expect(runCardDetail({ ...summary, status: "failed", cause: "server_restart" })).toBe("Paused by a server restart");
});
test("older summary cannot replace current", () => {
  expect(newerSummary(summary, { ...summary, rev: 1 })).toBe(summary);
});
