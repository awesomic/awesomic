import type { RunSummary } from "../../api/chat-v1-types";
export function newerSummary(current: RunSummary, incoming: RunSummary): RunSummary {
  return current.taskId === incoming.taskId && current.rev >= incoming.rev ? current : incoming;
}
export function runCardDetail(run: RunSummary): string {
  if (run.cause === "user_stop") return "Stopped";
  if (run.cause === "server_restart") return "Paused by a server restart";
  if (run.status === "needs_input")
    return `${run.forYou ? "Needs you" : "Waiting for answers"} · ${run.pendingQuestions} ${run.pendingQuestions === 1 ? "question" : "questions"}`;
  return run.status === "working" ? "Working" : run.status === "failed" ? "Failed" : "Done";
}
export function runElapsed(run: RunSummary, now = Date.now()): string {
  const seconds = Math.max(
    0,
    Math.floor(((run.settledAt ? Date.parse(run.settledAt) : now) - Date.parse(run.startedAt)) / 1000),
  );
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)} min`;
}
