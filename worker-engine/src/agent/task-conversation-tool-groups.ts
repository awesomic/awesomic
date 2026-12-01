import { Buffer } from "node:buffer";
import {
  serializeTaskConversationRow,
  TASK_CONVERSATION_GROUPED_MESSAGE_TYPES,
  type TaskConversationDisplayItem,
  type TaskConversationDisplayOptions,
} from "@/agent/task-conversation-display.ts";
import type { TaskConversationRow } from "@/agent/task-conversation-query.ts";

export function truncateTaskConversationPreview(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

export const TOOL_GROUP_MAX_TOOL_NAMES = 20;
export const TOOL_GROUP_MAX_PREVIEWS = 5;
/** Distinct tools a group counts calls for: enough for a plain-language summary, bounded for the page size. */
const TOOL_GROUP_MAX_TOOL_CALL_ENTRIES = 40;
export const TOOL_GROUP_PREVIEW_MAX_BYTES = 512;
export const TOOL_GROUP_PREVIEW_INPUT_FIELDS = [
  "description",
  "command",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
] as const;

/** Ids of the tool calls in `rows` whose result row is not among them. */
export function toolCallsWithoutResult(rows: readonly TaskConversationRow[]): string[] {
  const answered = new Set(
    rows.flatMap((row) => (row.messageType === "tool_result" && row.parentId ? [row.parentId] : [])),
  );
  return rows.flatMap((row) => (row.messageType === "tool_use" && !answered.has(row.id) ? [row.id] : []));
}

/**
 * Groups each contiguous same-session tool/thinking/sub-agent run. A group's
 * range reaches its calls' results even past a readable row or a page edge, so
 * an expanded group never shows a finished call as running. `toolResultSeqs`
 * maps a call id to the seq of a result that is not among `rows`.
 */
export function buildTaskConversationDisplayItems(
  rows: TaskConversationRow[],
  options: TaskConversationDisplayOptions = {},
  toolResultSeqs: ReadonlyMap<string, number> = new Map(),
): Array<{ item: TaskConversationDisplayItem; row: TaskConversationRow }> {
  const result: Array<{ item: TaskConversationDisplayItem; row: TaskConversationRow }> = [];
  const resultSeqs = new Map(toolResultSeqs);
  for (const row of rows) {
    if (row.messageType === "tool_result" && row.parentId && !resultSeqs.has(row.parentId)) {
      resultSeqs.set(row.parentId, row.seq);
    }
  }
  let group: TaskConversationRow[] = [];
  const emitGroup = () => {
    if (group.length === 0) return;
    const first = group[0] as TaskConversationRow;
    const last = group[group.length - 1] as TaskConversationRow;
    let toSeq = last.seq;
    const toolNames: string[] = [];
    const toolCallCounts = new Map<string, number>();
    const toolNameSet = new Set<string>();
    const previews: string[] = [];
    let callCount = 0;
    let thinkingCount = 0;
    let subagentCount = 0;
    for (const row of group) {
      const content = isRecord(row.content) ? row.content : null;
      if (row.messageType === "tool_use") {
        callCount += 1;
        toSeq = Math.max(toSeq, resultSeqs.get(row.id) ?? toSeq);
        const toolName = boundedText(content?.toolName, 200);
        if (toolName && (toolCallCounts.has(toolName) || toolCallCounts.size < TOOL_GROUP_MAX_TOOL_CALL_ENTRIES)) {
          toolCallCounts.set(toolName, (toolCallCounts.get(toolName) ?? 0) + 1);
        }
        if (toolName && !toolNameSet.has(toolName) && toolNames.length < TOOL_GROUP_MAX_TOOL_NAMES) {
          toolNameSet.add(toolName);
          toolNames.push(toolName);
        }
        const input = content && isRecord(content.input) ? content.input : null;
        const previewField = TOOL_GROUP_PREVIEW_INPUT_FIELDS.find(
          (key) => typeof input?.[key] === "string" && (input[key] as string).length > 0,
        );
        if (previews.length < TOOL_GROUP_MAX_PREVIEWS && toolName && previewField && input) {
          previews.push(
            truncateTaskConversationPreview(
              `${toolName}: ${input[previewField] as string}`,
              TOOL_GROUP_PREVIEW_MAX_BYTES,
            ),
          );
        }
      } else if (row.messageType === "thinking") {
        thinkingCount += 1;
        if (previews.length < TOOL_GROUP_MAX_PREVIEWS && typeof content?.text === "string" && content.text.length > 0) {
          previews.push(truncateTaskConversationPreview(content.text, TOOL_GROUP_PREVIEW_MAX_BYTES));
        }
      } else if (row.messageType === "sub_agent") {
        subagentCount += 1;
        if (
          previews.length < TOOL_GROUP_MAX_PREVIEWS &&
          typeof content?.agentName === "string" &&
          content.agentName.length > 0
        ) {
          previews.push(truncateTaskConversationPreview(content.agentName, TOOL_GROUP_PREVIEW_MAX_BYTES));
        }
      }
    }
    if (callCount + thinkingCount + subagentCount > 0) {
      result.push({
        row: first,
        item: {
          id: `tool_group:${first.sessionId}:${first.seq}`,
          epoch_index: first.epochIndex,
          seq: first.seq,
          created_at: first.createdAt.toISOString(),
          type: "tool_group",
          session_id: first.sessionId,
          from_seq: first.seq,
          to_seq: toSeq,
          tool_names: toolNames,
          ...(options.includeToolCalls
            ? { tool_calls: Array.from(toolCallCounts, ([name, count]) => ({ name, count })) }
            : {}),
          call_count: callCount,
          thinking_count: thinkingCount,
          subagent_count: subagentCount,
          previews,
          content_truncated: true,
        },
      });
    }
    group = [];
  };
  for (const row of rows) {
    const item = serializeTaskConversationRow(row, options);
    if (item) {
      emitGroup();
      result.push({ item, row });
    } else if (TASK_CONVERSATION_GROUPED_MESSAGE_TYPES.has(row.messageType)) {
      if (group.length > 0 && group[0]?.sessionId !== row.sessionId) emitGroup();
      group.push(row);
    }
  }
  emitGroup();
  return result;
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
