import type { AgentEventEnvelope, AgentSessionStatus } from "../api/agent-session";
import { isSubagentEnvelope } from "./agent-transcript-groups";
import { isConnectedAppTool } from "./connected-app-tools";
import { AgentNames, displayPaths } from "./display-paths";
import { projectReasoningPreview } from "./reasoning-preview";
import {
  backgroundWorkStoppedNote,
  formatReportedBackgroundWorkAge,
  type ReportedBackgroundWork,
} from "./reported-background-work";
import { isStoppedSubAgent, isStoppedToolResult } from "./sub-agent-status";
import { normalizeToolActivity, type ToolActivityCategory } from "./tool-activity";
import type { TurnWorkPreview } from "./turn-work-preview";

export type MobileActivityStatus = "running" | "completed" | "failed" | "queued" | "stopped";
export type MobileActivityKind = ToolActivityCategory | "thinking" | "context" | "generating" | "summary" | "agent";
export interface MobileActivityEntry {
  id: string;
  kind: MobileActivityKind;
  label: string;
  createdAt: string;
  status: MobileActivityStatus | null;
  envelopes: AgentEventEnvelope[];
  detail?: string;
}

const MOBILE_ACTIVITY_ROW_TYPES = new Set<AgentEventEnvelope["content"]["type"]>([
  "thinking",
  "tool_use",
  "tool_result",
  "tool_summary",
  "sub_agent",
  "compact_boundary",
]);

/** Standalone transcript rows that fold into the phone activity summary; every other type stays inline. */
export function isMobileToolActivity(envelope: AgentEventEnvelope): boolean {
  return MOBILE_ACTIVITY_ROW_TYPES.has(envelope.content.type);
}

function unresolvedStatus(status: AgentSessionStatus | null): MobileActivityStatus {
  if (status === "queued") return "queued";
  if (status === "error") return "failed";
  if (status === "idle" || status === "archived" || status === "interrupted") return "stopped";
  return "running";
}

function groupStatus(
  left: MobileActivityStatus | null,
  right: MobileActivityStatus | null,
): MobileActivityStatus | null {
  const priority: (MobileActivityStatus | null)[] = ["failed", "running", "queued", "stopped", "completed", null];
  return priority.indexOf(left) < priority.indexOf(right) ? left : right;
}

/** Presentation only: keep stream order and join adjacent calls of the same tool. */
export function buildMobileActivityEntries(
  envelopes: readonly AgentEventEnvelope[],
  sessionStatus: AgentSessionStatus | null,
  reportedBackgroundWork: ReportedBackgroundWork,
  nowMs = Date.now(),
): MobileActivityEntry[] {
  const activeBackgroundById = new Map(
    reportedBackgroundWork.activeTasks.map((task) => [task.subagentId, task] as const),
  );
  const results = new Map<string, Extract<AgentEventEnvelope["content"], { type: "tool_result" }>>();
  // A completion often omits the name its start carried; never fall back to the raw tool-use id.
  const agentNames = new AgentNames();
  for (const envelope of envelopes) {
    if (envelope.content.type !== "tool_result") continue;
    results.set(`${envelope.sessionId}:${envelope.content.toolUseId}`, envelope.content);
    if (envelope.parentId) results.set(`${envelope.sessionId}:${envelope.parentId}`, envelope.content);
  }
  // Lifecycle events are state transitions, not work: only each session's latest
  // one is shown, so a finished turn never keeps an "In progress" Generating row.
  const latestLifecycleBySession = new Map<string, string>();
  for (const envelope of envelopes) {
    if (envelope.content.type === "lifecycle") latestLifecycleBySession.set(envelope.sessionId, envelope.id);
  }
  const entries: MobileActivityEntry[] = [];
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "lifecycle" && latestLifecycleBySession.get(envelope.sessionId) !== envelope.id) continue;
    if (
      (payload.type === "message" && !isSubagentEnvelope(envelope)) ||
      payload.type === "tool_result" ||
      payload.type === "agent_answer"
    )
      continue;
    let kind: MobileActivityKind = "unknown";
    let label = "Activity";
    let status: MobileActivityStatus | null = null;
    if (payload.type === "tool_use") {
      agentNames.noteToolUse(payload.toolName, payload.toolUseId, payload.input);
      const activity = normalizeToolActivity(payload.toolName, { input: payload.input });
      kind = activity.category;
      label = activity.label;
      if (activity.category === "read" && label === "Read file") label = "Read files";
      if (/(?:^|[_ .-])(memory|memories|context)(?:$|[_ .-])/i.test(payload.toolName)) {
        kind = "context";
      }
      const result =
        results.get(`${envelope.sessionId}:${envelope.id}`) ??
        results.get(`${envelope.sessionId}:${payload.toolUseId}`);
      status = result
        ? isStoppedToolResult(result)
          ? "stopped"
          : result.isError
            ? "failed"
            : "completed"
        : unresolvedStatus(sessionStatus);
      const previous = entries.at(-1);
      const previousTool = previous?.envelopes.at(-1);
      if (
        previous?.kind === kind &&
        previousTool?.sessionId === envelope.sessionId &&
        previousTool.content.type === "tool_use" &&
        // Connected-app calls read as their app alone, so every call into the same app joins one row.
        (previousTool.content.toolName === payload.toolName ||
          (isConnectedAppTool(previousTool.content.toolName) && isConnectedAppTool(payload.toolName))) &&
        previous.label === label
      ) {
        previous.envelopes.push(envelope);
        previous.status = groupStatus(previous.status, status);
        continue;
      }
    } else if (payload.type === "thinking") {
      if (!projectReasoningPreview(payload.text).text.trim()) continue;
      kind = "thinking";
      label = "Thinking";
    } else if (payload.type === "tool_summary") {
      kind = "summary";
      label = "Activity summary";
    } else if (payload.type === "lifecycle") {
      kind = "generating";
      status = payload.status === "idle" ? "completed" : unresolvedStatus(payload.status);
      label =
        payload.status === "idle"
          ? "Completed"
          : payload.status === "queued"
            ? "Queued"
            : payload.status === "awaiting_user"
              ? "Waiting for you"
              : payload.status === "compacting"
                ? "Compacting context"
                : "Generating";
    } else if (payload.type === "compact_boundary") {
      kind = "context";
      label = "Context compacted";
    } else if (payload.type === "file_write") {
      kind = "write";
      label = "File updated";
      status = "completed";
    } else if (payload.type === "agent_question") {
      kind = "question";
      label = "Question";
    } else if (payload.type === "error") {
      label = "Error";
      status = "failed";
    } else if (payload.type === "sub_agent") {
      kind = "agent";
      label = agentNames.name(payload.subagentId, payload.agentName);
      if (payload.kind === "started") {
        const activeTask = activeBackgroundById.get(payload.subagentId);
        if (!activeTask || activeTask.envelope.id !== envelope.id) continue;
        status = "running";
        entries.push({
          id: envelope.id,
          kind,
          label,
          createdAt: envelope.createdAt,
          status,
          detail: `No completion reported · ${formatReportedBackgroundWorkAge(activeTask.startedAt, nowMs)}`,
          envelopes: [envelope],
        });
        continue;
      }
      status = isStoppedSubAgent(payload) ? "stopped" : payload.kind === "errored" ? "failed" : "completed";
    } else if (payload.type === "message" && isSubagentEnvelope(envelope)) {
      kind = "agent";
      label = "Agent activity";
    } else {
      continue;
    }
    entries.push({ id: envelope.id, kind, label, createdAt: envelope.createdAt, status, envelopes: [envelope] });
  }
  if (reportedBackgroundWork.stoppedAtTurnEnd) {
    const terminalEnvelope = reportedBackgroundWork.stoppedAtTurnEnd.envelope;
    entries.push({
      id: `background-stopped:${terminalEnvelope.id}`,
      kind: "agent",
      label: backgroundWorkStoppedNote(reportedBackgroundWork.stoppedAtTurnEnd),
      createdAt: terminalEnvelope.createdAt,
      status: "stopped",
      envelopes: [terminalEnvelope],
    });
  }
  return entries;
}

/** Summary list order: the turn's current state leads, then the newest work first, inside groups too. */
export function newestFirstActivity(entries: readonly MobileActivityEntry[]): MobileActivityEntry[] {
  const state = entries.filter((entry) => entry.kind === "generating");
  const work = entries
    .filter((entry) => entry.kind !== "generating")
    .map((entry) => (entry.envelopes.length > 1 ? { ...entry, envelopes: [...entry.envelopes].reverse() } : entry))
    .reverse();
  return [...state, ...work];
}

export function mobileActivitySummary(entries: readonly MobileActivityEntry[]): string {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const payload = entry?.envelopes[0]?.content;
    if (payload?.type === "thinking")
      return (
        displayPaths(projectReasoningPreview(payload.text).text)
          .split("\n")
          .find((line) => line.trim())
          ?.trim() || "Agent activity"
      );
  }
  return entries.at(-1)?.label ?? "Agent activity";
}

/** One-paragraph plain-text gist of a reasoning entry for the inline step list; null for other kinds. */
export function mobileActivityReasoningGist(entry: MobileActivityEntry): string | null {
  const payload = entry.envelopes[0]?.content;
  return payload?.type === "thinking" ? reasoningGist(payload.text) : null;
}

/** One plain paragraph of a reasoning block: list markers, emphasis and line breaks flattened. */
export function reasoningGist(text: string): string | null {
  const gist = displayPaths(projectReasoningPreview(text).text)
    .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6})\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return gist || null;
}

/** Steps the inline reasoning card lists: the turn's work, newest first, without the turn-state rows the title already says. */
export function mobileActivitySteps(entries: readonly MobileActivityEntry[]): MobileActivityEntry[] {
  return newestFirstActivity(entries).filter((entry) => entry.kind !== "generating");
}

/**
 * Reasoning-card title for a turn, from the turn's own status: a finished turn never reads as running.
 * A question turn the user already answered (`endedByNextTurn`) reads as done, not as still waiting.
 */
export function mobileActivityTitle(status: AgentSessionStatus | null, endedByNextTurn = false): string {
  if (endedByNextTurn && status === "awaiting_user") return "Worked on your request";
  switch (status) {
    case "running":
    case "queued":
    case "compacting":
      return "Working on your request";
    case "awaiting_user":
      return "Waiting for your answer";
    case "interrupted":
      return "Stopped";
    case "error":
      return "Stopped by an error";
    case "idle":
    case "archived":
    case null:
      return "Worked on your request";
  }
}

/** Only collapse contiguous activity. Message and feedback rows remain boundaries. */
export function groupMobileActivityRows<
  T extends {
    key: string;
    activityEnvelopes?: readonly AgentEventEnvelope[];
    activityReportedBackgroundWork?: ReportedBackgroundWork;
  },
>(
  rows: readonly T[],
): Array<{
  row: T;
  envelopes: readonly AgentEventEnvelope[] | null;
  reportedBackgroundWork?: ReportedBackgroundWork;
}> {
  const groups: Array<{
    row: T;
    envelopes: readonly AgentEventEnvelope[] | null;
    reportedBackgroundWork?: ReportedBackgroundWork;
  }> = [];
  for (const row of rows) {
    if (!row.activityEnvelopes?.length) {
      groups.push({ row, envelopes: null });
      continue;
    }
    const previous = groups.at(-1);
    // A lone row keeps its envelope array reference so the sheet's memoized
    // projection survives re-renders; only a real merge allocates.
    if (previous?.envelopes) {
      previous.envelopes = [...previous.envelopes, ...row.activityEnvelopes];
      if (row.activityReportedBackgroundWork) previous.reportedBackgroundWork = row.activityReportedBackgroundWork;
    } else {
      groups.push({
        row,
        envelopes: row.activityEnvelopes,
        ...(row.activityReportedBackgroundWork ? { reportedBackgroundWork: row.activityReportedBackgroundWork } : {}),
      });
    }
  }
  return groups;
}

/** A turn happening right now gets the live card; waiting, queued and finished turns keep the one-line title. */
function isLiveActivityStatus(status: AgentSessionStatus | null): boolean {
  return status === "running" || status === "compacting";
}

/** The group that shows the running turn's live card: the last activity group, while its turn still works. */
export function liveActivityGroupIndex(
  groups: readonly {
    row: { turnPart?: string | undefined; activitySessionStatus?: AgentSessionStatus | null };
    envelopes: readonly AgentEventEnvelope[] | null;
  }[],
  sessionStatus: AgentSessionStatus | null,
): number {
  let lastTurnStart = -1;
  let lastActivity = -1;
  groups.forEach(({ row, envelopes }, index) => {
    if (row.turnPart === "turn-start") lastTurnStart = index;
    if (envelopes) lastActivity = index;
  });
  const row = groups[lastActivity]?.row;
  if (!row || lastActivity < lastTurnStart) return -1;
  return isLiveActivityStatus(row.activitySessionStatus ?? sessionStatus) ? lastActivity : -1;
}

/**
 * The running turn's plan moves into its live card, so the separate plan card steps aside only
 * while that card is on screen: the phone's live activity group, or desktop's compact control
 * for the live preview (absent when the Summary dock is off, e.g. split view).
 */
export function liveCardShowsPlan({
  showActivePlan,
  isMobile,
  mobileLiveGroupIndex,
  desktopActivePreviewId,
  renderedRowKeys,
}: {
  showActivePlan: boolean;
  isMobile: boolean;
  mobileLiveGroupIndex: number;
  desktopActivePreviewId: string | null | undefined;
  renderedRowKeys: readonly string[];
}): boolean {
  if (!showActivePlan) return false;
  if (isMobile) return mobileLiveGroupIndex >= 0;
  return !!desktopActivePreviewId && renderedRowKeys.includes(desktopActivePreviewId);
}

/** Map a Work Preview's human state onto the session status the mobile sheet derives row states from. */
export function workPreviewActivityStatus(
  { status, live }: Pick<TurnWorkPreview, "status" | "live">,
  fallback: AgentSessionStatus | null,
): AgentSessionStatus | null {
  // A tool that failed mid-turn must not turn the rest of the running turn's tools into failures.
  if (live) return fallback;
  switch (status) {
    case "completed":
      return "idle";
    case "stopped":
    case "interrupted":
      return "interrupted";
    case "attention":
      return "error";
    case "waiting":
      return "awaiting_user";
    case "working":
      return fallback;
  }
}

/**
 * One seq-ordered pass: each Work Preview owns the envelopes it consumed plus the
 * root-session lifecycle events of its turn (from its root user message up to the
 * next root user message).
 */
export function collectWorkPreviewActivity(
  sessionEnvelopes: readonly AgentEventEnvelope[],
  previews: readonly TurnWorkPreview[],
): ReadonlyMap<string, readonly AgentEventEnvelope[]> {
  const previewByRoot = new Map(previews.map((preview) => [preview.rootUserEnvelopeId, preview]));
  const previewByConsumedId = new Map<string, TurnWorkPreview>();
  for (const preview of previews) {
    for (const id of preview.consumedEnvelopeIds) previewByConsumedId.set(id, preview);
  }
  const byPreviewId = new Map<string, AgentEventEnvelope[]>();
  let currentTurn: TurnWorkPreview | undefined;
  for (const envelope of sessionEnvelopes) {
    const payload = envelope.content;
    if (payload.type === "message" && payload.role === "user" && !envelope.subagentId) {
      currentTurn = previewByRoot.get(envelope.id);
      continue;
    }
    const owner =
      previewByConsumedId.get(envelope.id) ??
      (payload.type === "lifecycle" && !envelope.subagentId && currentTurn?.sessionId === envelope.sessionId
        ? currentTurn
        : undefined);
    if (!owner) continue;
    const list = byPreviewId.get(owner.id);
    if (list) list.push(envelope);
    else byPreviewId.set(owner.id, [envelope]);
  }
  return byPreviewId;
}
