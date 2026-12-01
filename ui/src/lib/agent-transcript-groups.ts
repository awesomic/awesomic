import type { AgentEventEnvelope } from "@/api/agent-session";
import { isTranscriptRenderableEnvelope } from "./agent-transcript-visibility";
import { isTransientWorkspaceFile } from "./agent-workspace-files";
import { previewTypeForPath } from "./preview-type";
import { isFailedToolResult, isStoppedSubAgent } from "./sub-agent-status";

export interface AgentActivitySummary {
  toolCount: number;
  fileCount: number;
  errorCount: number;
  pendingToolCount: number;
  hasPendingTool: boolean;
  hasError: boolean;
  label: string;
}

export type AgentTranscriptRow =
  | { kind: "envelope"; envelope: AgentEventEnvelope }
  | {
      kind: "activity";
      id: string;
      envelopes: readonly AgentEventEnvelope[];
      summary: AgentActivitySummary;
    };

export function shouldAutoOpenActivityGroup({
  rowIndex,
  rowCount,
  summary,
  isRunTerminal,
}: {
  rowIndex: number;
  rowCount: number;
  summary: Pick<AgentActivitySummary, "hasPendingTool">;
  isRunTerminal: boolean;
}): boolean {
  return summary.hasPendingTool || (!isRunTerminal && rowIndex === rowCount - 1);
}

/**
 * The next open state of an activity group whose auto-open rule just changed.
 * The rule may open a group the user has not touched, but never closes one: a
 * group folding shut when the next message lands moves everything below it
 * (`shouldFoldFinishedActivityGroup` folds it later, out of view).
 * Once the user toggles a group, their choice stays.
 */
export function nextActivityGroupOpen({
  open,
  userToggled,
  wasAutoOpen,
  autoOpen,
}: {
  open: boolean;
  userToggled: boolean;
  wasAutoOpen: boolean;
  autoOpen: boolean;
}): boolean {
  if (userToggled) return open;
  return open || (autoOpen && !wasAutoOpen);
}

/**
 * Whether a finished group the auto-open rule left open should fold now. It
 * folds only once it sits entirely above the reader's view, so a long live
 * turn does not pile up open groups and the fold never moves what they see.
 */
export function shouldFoldFinishedActivityGroup({
  open,
  userToggled,
  autoOpen,
  groupBottom,
  viewTop,
}: {
  open: boolean;
  userToggled: boolean;
  autoOpen: boolean;
  groupBottom: number;
  viewTop: number;
}): boolean {
  return open && !userToggled && !autoOpen && groupBottom <= viewTop;
}

export function groupAgentTranscript(envelopes: readonly AgentEventEnvelope[]): AgentTranscriptRow[] {
  const rows: AgentTranscriptRow[] = [];
  let pendingActivity: AgentEventEnvelope[] = [];
  const pageResultIds = collectPageResultWriteIds(envelopes);

  const flushActivity = () => {
    if (pendingActivity.length === 0) return;
    const first = pendingActivity[0];
    const last = pendingActivity[pendingActivity.length - 1];
    if (!first || !last) return;
    rows.push({
      kind: "activity",
      id: `activity-${first.id}`,
      envelopes: pendingActivity,
      summary: summarizeActivity(pendingActivity),
    });
    pendingActivity = [];
  };

  for (const envelope of envelopes) {
    if (envelope.content.type === "lifecycle" && !isTranscriptRenderableEnvelope(envelope)) continue;
    // A generated page (html) is the result, not "behind the scenes" — surface
    // it as a standalone row (with the inline Preview button) instead of folding
    // it into the activity group.
    if (pageResultIds.has(envelope.id)) {
      flushActivity();
      rows.push({ kind: "envelope", envelope });
      continue;
    }
    if (isActivityEnvelope(envelope)) {
      pendingActivity.push(envelope);
      continue;
    }

    flushActivity();
    rows.push({ kind: "envelope", envelope });
  }

  flushActivity();
  return rows;
}

/**
 * Envelope ids of the latest non-deleted html page write per path. These are
 * promoted out of the activity group so a finished page generation shows a
 * prominent, previewable result card in the chat timeline.
 */
function collectPageResultWriteIds(envelopes: readonly AgentEventEnvelope[]): Set<string> {
  const latestByPath = new Map<string, string>();
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type !== "file_write") continue;
    const deleted = payload.deletedAt !== null && payload.deletedAt !== undefined;
    if (deleted || isTransientWorkspaceFile(payload.path, deleted)) continue;
    if (previewTypeForPath(payload.path) !== "html") continue;
    latestByPath.set(payload.path, envelope.id);
  }
  return new Set(latestByPath.values());
}

function summarizeActivity(envelopes: readonly AgentEventEnvelope[]): AgentActivitySummary {
  const toolUseIds = new Set<string>();
  const completedToolUseIds = new Set<string>();
  let toolCount = 0;
  let fileCount = 0;
  let errorCount = 0;

  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "tool_use") {
      toolCount += 1;
      toolUseIds.add(payload.toolUseId);
    } else if (payload.type === "tool_result") {
      completedToolUseIds.add(payload.toolUseId);
      if (isFailedToolResult(payload)) errorCount += 1;
    } else if (payload.type === "file_write" && (payload.deletedAt === null || payload.deletedAt === undefined)) {
      fileCount += 1;
    } else if (payload.type === "error") {
      errorCount += 1;
    } else if (payload.type === "sub_agent" && payload.kind === "errored" && !isStoppedSubAgent(payload)) {
      errorCount += 1;
    }
  }

  const pendingToolCount = [...toolUseIds].filter((toolUseId) => !completedToolUseIds.has(toolUseId)).length;
  return {
    toolCount,
    fileCount,
    errorCount,
    pendingToolCount,
    hasPendingTool: pendingToolCount > 0,
    hasError: errorCount > 0,
    label: formatActivityLabel({ toolCount, fileCount, errorCount }),
  };
}

function isActivityEnvelope(envelope: AgentEventEnvelope): boolean {
  switch (envelope.content.type) {
    case "message":
      return isSubagentEnvelope(envelope);
    case "thinking":
      return isSubagentEnvelope(envelope);
    case "tool_use":
    case "tool_result":
    case "file_write":
    case "sub_agent":
      return true;
    case "error":
      // Root turn failures are ordinary transcript messages. Subagent errors
      // stay behind the scenes with the rest of their activity.
      return isSubagentEnvelope(envelope);
    case "lifecycle":
    case "agent_question":
    case "agent_answer":
    case "compact_boundary":
    case "model_fallback":
    case "tool_summary":
    case "boot_note":
      return false;
    default: {
      const _never: never = envelope.content;
      void _never;
      return false;
    }
  }
}

export function isSubagentEnvelope(envelope: AgentEventEnvelope): boolean {
  if (typeof envelope.subagentId === "string" && envelope.subagentId.trim().length > 0) return true;
  const payload = envelope.content;
  return "subagentId" in payload && typeof payload.subagentId === "string" && payload.subagentId.trim().length > 0;
}

function formatActivityLabel({
  toolCount,
  fileCount,
  errorCount,
}: {
  toolCount: number;
  fileCount: number;
  errorCount: number;
}): string {
  const parts: string[] = [];
  if (toolCount > 0) parts.push(`${toolCount} ${toolCount === 1 ? "step" : "steps"}`);
  if (fileCount > 0) parts.push(`${fileCount} ${fileCount === 1 ? "file" : "files"}`);
  if (errorCount > 0) parts.push(`${errorCount} ${errorCount === 1 ? "notice" : "notices"}`);
  return parts.length > 0 ? parts.join(", ") : "Agent activity";
}
