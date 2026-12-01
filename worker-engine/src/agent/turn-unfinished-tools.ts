/**
 * Tool calls still in flight when a turn ends early. The provider is cut off on
 * Stop or failure and never reports their results, so without one the transcript
 * keeps showing those tools as running forever (a reload included). The loop
 * settles each with an explicit terminal result instead: at the turn's end, and
 * when a sub-agent (a run_agent or Fusion child) fails or is stopped mid-call. Provider-neutral: it
 * reads only the loop's own outstanding-call bookkeeping.
 */

import type { AgentEventPayload } from "@/shared/types/events.ts";
import { CHILD_STOPPED_MESSAGE } from "./agent-call/runner.ts";
import { questionToolCallKey } from "./next-turn-question-close.ts";

export interface OutstandingToolCall {
  toolUseId: string;
  subagentId: string | null;
}

export const TOOL_STOPPED_RESULT = "Stopped before this tool finished.";
export const TOOL_TURN_ENDED_RESULT = "The turn ended before this tool finished.";
export const TOOL_SUBAGENT_ENDED_RESULT = "The sub-agent ended before this tool finished.";

/** Pure: the terminal result for every unfinished call, linked to its tool_use row. */
export function unfinishedToolResults(
  outstanding: ReadonlyMap<string, OutstandingToolCall>,
  toolUseRows: ReadonlyMap<string, string>,
  output: string,
): Array<{ content: AgentEventPayload; parentId: string | null; subagentId: string | null }> {
  return [...outstanding].map(([callKey, call]) => ({
    content: {
      type: "tool_result",
      toolUseId: call.toolUseId,
      output,
      isError: true,
      ...(call.subagentId ? { subagentId: call.subagentId } : {}),
    } as AgentEventPayload,
    parentId: toolUseRows.get(callKey) ?? null,
    subagentId: call.subagentId,
  }));
}

/**
 * The loop's per-turn tool-call bookkeeping: which calls are open (tool_use seen,
 * tool_result not) and the transcript row of each tool_use. Keys carry the
 * owning sub-agent (`questionToolCallKey`) because parallel children reuse ids
 * (Codex numbers items per thread); a Map, so a provider that re-emits a
 * tool_use for one call does not inflate it. While any call is open the
 * provider is legitimately blocked on a tool, so the no-progress timer stays off.
 */
export class TurnToolCallLedger {
  private readonly open = new Map<string, OutstandingToolCall>();
  private readonly rows = new Map<string, string>();

  get size(): number {
    return this.open.size;
  }

  opened(callKey: string, call: OutstandingToolCall, rowId: string): void {
    this.rows.set(callKey, rowId);
    this.open.set(callKey, call);
  }

  closed(callKey: string): void {
    this.open.delete(callKey);
  }

  rowOf(callKey: string): string | null {
    return this.rows.get(callKey) ?? null;
  }

  /** A sub-agent that ended normally, or whose parent tool returned (Claude Task), can finish none of its calls. */
  dropSubagent(subagentId: string): void {
    this.takeSubagent(subagentId);
  }

  /** A failed or stopped sub-agent's open calls, settled rather than left running. */
  settleSubagent(subagentId: string, failureMessage: string | undefined) {
    const output = failureMessage === CHILD_STOPPED_MESSAGE ? TOOL_STOPPED_RESULT : TOOL_SUBAGENT_ENDED_RESULT;
    return unfinishedToolResults(this.takeSubagent(subagentId), this.rows, output);
  }

  /** Every call still open when a stopped or failed turn ends. */
  settleAll(stopped: boolean) {
    const results = unfinishedToolResults(this.open, this.rows, stopped ? TOOL_STOPPED_RESULT : TOOL_TURN_ENDED_RESULT);
    this.open.clear();
    return results;
  }

  private takeSubagent(subagentId: string): Map<string, OutstandingToolCall> {
    const prefix = questionToolCallKey(subagentId, "");
    const taken = new Map([...this.open].filter(([key]) => key.startsWith(prefix)));
    for (const key of taken.keys()) this.open.delete(key);
    return taken;
  }
}
