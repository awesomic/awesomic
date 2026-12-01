import type { AgentSessionStatus, TaskSessionResponse } from "@/api/agent-session";

/**
 * Polls a task's agent session until it stops running, then resolves with its
 * terminal status — or `null` if the session is still running when the deadline
 * elapses.
 *
 * Extracted from `ProjectCanvasPage.tsx` (PR #392) so the polling loop and its
 * three outcomes (status flipped off "running", session swapped out, timeout)
 * are unit-testable with an injected clock/sleep, without mounting the page
 * (AGENTS.md § Large-file rule).
 */
export const AGENT_STOP_POLL_MS = 250;
export const AGENT_STOP_TIMEOUT_MS = 8_000;

export interface AgentStopPollDeps {
  getSession: (taskId: string) => Promise<Pick<TaskSessionResponse, "sessionId" | "status">>;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export async function waitForAgentSessionToStop(
  taskId: string,
  sessionId: string,
  deps: AgentStopPollDeps,
): Promise<AgentSessionStatus | null> {
  const timeoutMs = deps.timeoutMs ?? AGENT_STOP_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? AGENT_STOP_POLL_MS;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const session = await deps.getSession(taskId);
    // Session was replaced, or the current one stopped running -> we're done.
    if (session.sessionId !== sessionId || session.status !== "running") return session.status;
    await sleep(pollMs);
  }
  return null;
}
