/**
 * How a sub-agent's lifecycle event reads in the chat. A sub-agent the user
 * stopped (Stop, or its turn ending) reports the failure cause
 * `SUB_AGENT_STOPPED_CAUSE`; that is a neutral "stopped", not an error.
 */

/** Mirrors `CHILD_STOPPED_MESSAGE` in `worker-engine/src/agent/agent-call/runner.ts` (parity-tested). */
export const SUB_AGENT_STOPPED_CAUSE = "Stopped";

interface SubAgentStatusPayload {
  kind: "started" | "completed" | "errored";
  failureCause?: string | undefined;
}

export function isStoppedSubAgent(payload: SubAgentStatusPayload): boolean {
  return payload.kind === "errored" && payload.failureCause === SUB_AGENT_STOPPED_CAUSE;
}

/** The verb after the agent's name, and the cause to show after it (none for a stop). */
export function subAgentStatusText(payload: SubAgentStatusPayload): { verb: string; cause: string | null } {
  if (isStoppedSubAgent(payload)) return { verb: "stopped", cause: null };
  return { verb: payload.kind, cause: payload.kind === "errored" ? (payload.failureCause ?? null) : null };
}

/**
 * Mirrors `TOOL_STOPPED_RESULT` in `worker-engine/src/agent/turn-unfinished-tools.ts` (parity-tested):
 * the result the worker writes for a tool call the user's Stop cut off.
 */
export const TOOL_STOPPED_OUTPUT = "Stopped before this tool finished.";

/** A tool call the user stopped: neutral "stopped", never a failure or an error count. */
export function isStoppedToolResult(result: { isError: boolean; output?: unknown } | undefined | null): boolean {
  return result?.isError === true && result.output === TOOL_STOPPED_OUTPUT;
}

/** A tool result that is a real failure (an error, not the user's Stop). */
export function isFailedToolResult(result: { isError: boolean; output?: unknown } | undefined | null): boolean {
  return result?.isError === true && !isStoppedToolResult(result);
}
