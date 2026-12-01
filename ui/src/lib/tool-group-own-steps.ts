import type { AgentEventEnvelope } from "../api/agent-session";
import type { TaskConversationToolGroup } from "../api/task-conversation";

/**
 * The steps a history tool group owns, out of its loaded seq range. A group's
 * range reaches its calls' results, which can lie past a later group's calls
 * (text, call B, result A): those later calls belong to the later group. A
 * group's own calls, thoughts and sub-agents are the first of each kind from
 * its first seq, as many as the group counts. Results are kept for lookup.
 */
export function ownToolGroupSteps(
  messages: readonly AgentEventEnvelope[],
  group: Pick<TaskConversationToolGroup, "callCount" | "thinkingCount" | "subagentCount">,
): AgentEventEnvelope[] {
  const left = { tool_use: group.callCount, thinking: group.thinkingCount, sub_agent: group.subagentCount };
  return messages.filter((envelope) => {
    const type = envelope.content.type;
    if (type !== "tool_use" && type !== "thinking" && type !== "sub_agent") return true;
    if (left[type] <= 0) return false;
    left[type] -= 1;
    return true;
  });
}
