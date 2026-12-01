import type { AgentEventEnvelope, AgentInterruptReason, AgentSessionStatus } from "../api/agent-session";
import { fusionProviderOfSubagentId } from "./agent-fusion-ui";
import { describeConnectedAppTool } from "./connected-app-tools";
import {
  type ReasoningNarrationInput,
  type ReasoningPreview,
  selectSemanticReasoningPreview,
} from "./reasoning-preview";
import { deriveReportedBackgroundWork, type ReportedBackgroundWork } from "./reported-background-work";
import { buildSubAgentRuns, type SubAgentRun } from "./sub-agent-runs";
import { isFailedToolResult, isStoppedSubAgent } from "./sub-agent-status";
import { installedAppServerKey, normalizeToolActivity, type ToolActivityCategory } from "./tool-activity";

/** `stopped` is the user's own Stop; `interrupted` is Studio cutting the turn off (an update, a computer restart). */
export type WorkPreviewStatus = "working" | "waiting" | "attention" | "stopped" | "interrupted" | "completed";

export type RoutineWorkCategory = Extract<ToolActivityCategory, "read" | "search" | "fetch" | "glob">;

export interface RoutineWorkGroup {
  category: RoutineWorkCategory;
  count: number;
  envelopes: readonly AgentEventEnvelope[];
}

export interface WorkPreviewAnnouncement {
  stateKey: string;
  stateText: string;
  blockingText: string | null;
  blockingEventId: string | null;
}

export interface TurnWorkPreview {
  id: string;
  rootUserEnvelopeId: string;
  sessionId: string;
  status: WorkPreviewStatus;
  /** The turn is still running. A failed tool flags `attention` without ending it. */
  live: boolean;
  narration: ReasoningPreview | null;
  routineGroups: readonly RoutineWorkGroup[];
  consequentialEnvelopes: readonly AgentEventEnvelope[];
  consumedEnvelopeIds: readonly string[];
  evidenceRevision: string;
  summaryText: string;
  startedAtMs: number | null;
  durationMs: number | null;
  announcement: WorkPreviewAnnouncement;
  reportedBackgroundWork: ReportedBackgroundWork;
  /**
   * The turn's `run_agent` children, one card each. Every run's first lifecycle
   * envelope stays in `consequentialEnvelopes` as its card's place; its later
   * lifecycle rows are folded into the card.
   */
  subAgentRuns: readonly SubAgentRun[];
}

const CONSUMED_ROOT_WORK_TYPES = new Set<AgentEventEnvelope["content"]["type"]>([
  "thinking",
  "tool_use",
  "tool_result",
  "agent_question",
  "agent_answer",
  "file_write",
  "sub_agent",
]);
/** A subagent's own work the turn's Summary lists; its questions and other rows stay in the chat. */
const SUBAGENT_WORK_TYPES = new Set<AgentEventEnvelope["content"]["type"]>([
  "message",
  "thinking",
  "tool_use",
  "tool_result",
  "error",
]);
const ACTIVE_SESSION_STATUS_FALLBACKS = new Set<AgentSessionStatus>(["queued", "running", "awaiting_user"]);
const COLLAPSED_ACTIVITY_CATEGORY_LIMIT = 3;
/** Summary keys with their own copy; every other tool category folds into one "other" part. */
const SUMMARY_CATEGORY_KEYS = new Set<string>([
  "read",
  "search",
  "fetch",
  "glob",
  "command",
  "write",
  "question",
  "confirmation",
  "asset",
] satisfies ToolActivityCategory[]);
const APP_SUMMARY_KEY_PREFIX = "app:";
const OTHER_TOOLS_SUMMARY_KEY = "other";

interface TurnDraft {
  rootUser: AgentEventEnvelope;
  events: AgentEventEnvelope[];
  subagentEnvelopeIds: string[];
  /** `sub_agent` lifecycle rows and every child row, in store order, for `buildSubAgentRuns`. */
  subAgentRunEnvelopes: AgentEventEnvelope[];
  narrationInputs: ReasoningNarrationInput[];
  toolUseByEnvelopeId: Map<string, AgentEventEnvelope>;
  toolUseByToolId: Map<string, AgentEventEnvelope>;
  resultByToolEnvelopeId: Map<string, AgentEventEnvelope>;
  latestStatus: AgentSessionStatus | null;
  latestInterruptReason: AgentInterruptReason | null;
  hasLifecycle: boolean;
  statusFromSessionOption: boolean;
  completedByAssistant: boolean;
  hasUserFacingAssistantMessage: boolean;
  endedByNextTurn: boolean;
}

interface BuildTurnWorkPreviewsOptions {
  /**
   * Authoritative current status from `resolveAgentSessionDisplayState`.
   * It overrides stale lifecycle state on the latest turn only; historical
   * turns keep their transcript-owned lifecycle and blocking state.
   */
  resolvedCurrentStatus?: AgentSessionStatus | null;
}

/**
 * Derive Work Preview state in store order. The chat-session store owns
 * sequence reconciliation, so this function deliberately does not sort.
 *
 * Pass 1 assigns each root envelope to a turn and pairs tool results. Finalizing
 * a turn walks only that turn's assigned events once more, keeping the
 * derivation linear and visiting every assigned envelope at most twice.
 */
export function buildTurnWorkPreviews(
  envelopes: readonly AgentEventEnvelope[],
  options: BuildTurnWorkPreviewsOptions = {},
): TurnWorkPreview[] {
  const drafts: TurnDraft[] = [];
  let current: TurnDraft | null = null;

  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "message" && payload.role === "user" && !hasSubagentId(envelope)) {
      if (current) {
        current.endedByNextTurn = true;
        current.narrationInputs.push({ kind: "activity_boundary" });
      }
      current = {
        rootUser: envelope,
        events: [],
        subagentEnvelopeIds: [],
        subAgentRunEnvelopes: [],
        narrationInputs: [],
        toolUseByEnvelopeId: new Map(),
        toolUseByToolId: new Map(),
        resultByToolEnvelopeId: new Map(),
        latestStatus: null,
        latestInterruptReason: null,
        hasLifecycle: false,
        statusFromSessionOption: false,
        completedByAssistant: false,
        hasUserFacingAssistantMessage: false,
        endedByNextTurn: false,
      };
      drafts.push(current);
      continue;
    }

    if (!current) continue;
    const subagentId = payload.type === "sub_agent" ? null : subagentIdOf(envelope);
    // Fusion children keep their own participant timeline in the chat.
    if (subagentId !== null && fusionProviderOfSubagentId(subagentId) !== null) continue;
    // A file a subagent wrote is the turn's outcome, so it takes the root path below.
    if (subagentId !== null && payload.type !== "file_write") {
      // The rest of a subagent's work lives in this turn's card and Summary; it never
      // steers the root turn's state or narration. Anything else stays in the chat.
      if (SUBAGENT_WORK_TYPES.has(payload.type)) {
        current.subagentEnvelopeIds.push(envelope.id);
        current.subAgentRunEnvelopes.push(envelope);
      }
      continue;
    }
    if (payload.type === "sub_agent") current.subAgentRunEnvelopes.push(envelope);

    current.events.push(envelope);
    if (payload.type === "thinking") {
      current.narrationInputs.push({ kind: "fragment", text: payload.text });
      current.narrationInputs.push({ kind: "transport_batch_boundary" });
      continue;
    }

    current.narrationInputs.push({ kind: "activity_boundary" });
    if (payload.type === "tool_use") {
      current.toolUseByEnvelopeId.set(envelope.id, envelope);
      current.toolUseByToolId.set(payload.toolUseId, envelope);
    } else if (payload.type === "tool_result") {
      const toolUse = envelope.parentId
        ? current.toolUseByEnvelopeId.get(envelope.parentId)
        : current.toolUseByToolId.get(payload.toolUseId);
      if (toolUse) current.resultByToolEnvelopeId.set(toolUse.id, envelope);
    } else if (payload.type === "lifecycle") {
      current.latestStatus = payload.status;
      current.latestInterruptReason = payload.interruptReason ?? null;
      current.hasLifecycle = true;
    } else if (payload.type === "message" && payload.role === "assistant") {
      current.completedByAssistant = true;
      if (payload.text.trim().length > 0) current.hasUserFacingAssistantMessage = true;
    }
  }

  if (current && options.resolvedCurrentStatus != null) {
    current.latestStatus = options.resolvedCurrentStatus;
    current.statusFromSessionOption = true;
  }

  // One transcript-wide map, the same one AgentChatView gives the tool cards.
  const appNames = collectMentionedAppNames(envelopes);
  const previews: TurnWorkPreview[] = [];
  for (const draft of drafts) {
    const preview = finalizeTurnDraft(draft, appNames);
    if (preview) previews.push(preview);
  }
  return previews;
}

function finalizeTurnDraft(draft: TurnDraft, appNames: ReadonlyMap<string, string>): TurnWorkPreview | null {
  const routineByCategory = new Map<RoutineWorkCategory, AgentEventEnvelope[]>();
  const activityCounts = new Map<string, number>();
  const consequentialEnvelopes: AgentEventEnvelope[] = [];
  const consumedEnvelopeIds: string[] = [...draft.subagentEnvelopeIds];
  const evidenceRevisionParts: string[] = [];
  let hasError = false;
  let firstErrorEnvelopeId: string | null = null;
  const pendingQuestions = new Map<string, string>();
  // A file is one card however many times the turn wrote it: the latest write
  // carries its current size (or its deletion), so earlier writes are stale.
  const latestFileWriteIdByPath = new Map<string, string>();
  const rootTurnAtMs = parseEnvelopeTime(draft.rootUser);
  let firstWorkAtMs: number | null = rootTurnAtMs;
  let lastWorkAtMs: number | null = rootTurnAtMs;

  for (const envelope of draft.events) {
    const payload = envelope.content;
    // Root failures render as standalone assistant-style transcript messages;
    // keep their terminal attention state on the preview, but do not consume
    // or disclose the error itself inside Behind the scenes.
    if (payload.type === "error" && !hasSubagentId(envelope)) {
      evidenceRevisionParts.push(envelope.id);
      hasError = true;
      firstErrorEnvelopeId ??= envelope.id;
      continue;
    }
    const eventAtMs = parseEnvelopeTime(envelope);
    if (eventAtMs !== null) {
      firstWorkAtMs ??= eventAtMs;
      lastWorkAtMs = eventAtMs;
    }
    if (CONSUMED_ROOT_WORK_TYPES.has(payload.type)) {
      consumedEnvelopeIds.push(envelope.id);
    }

    if (payload.type === "tool_use") {
      const result = draft.resultByToolEnvelopeId.get(envelope.id);
      // The user's Stop settles open calls with an error result; that is a stop, not a failure.
      const resultIsError = result?.content.type === "tool_result" && isFailedToolResult(result.content);
      const normalized = normalizeToolActivity(payload.toolName, {
        isError: resultIsError,
        appNames,
        input: payload.input,
      });
      evidenceRevisionParts.push(`${envelope.id}:${result?.id ?? "pending"}:${resultIsError ? "error" : "ok"}`);
      const summaryKey = toolSummaryKey(normalized.category, normalized.appLabel);
      // A tool lookup names the app in the summary but is not one of its calls.
      if (normalized.appLookup) activityCounts.set(summaryKey, activityCounts.get(summaryKey) ?? 0);
      else increment(activityCounts, summaryKey);
      if (normalized.routine) {
        const category = normalized.category as RoutineWorkCategory;
        const group = routineByCategory.get(category) ?? [];
        group.push(envelope);
        routineByCategory.set(category, group);
      } else if (continuesConnectedAppRow(consequentialEnvelopes.at(-1), payload.toolName, payload.input)) {
        // Back-to-back calls into one connected app are one row ("Hacker News"), showing the latest call.
        consequentialEnvelopes[consequentialEnvelopes.length - 1] = envelope;
      } else {
        consequentialEnvelopes.push(envelope);
      }
      if (resultIsError) {
        hasError = true;
        firstErrorEnvelopeId ??= envelope.id;
      }
    } else if (payload.type === "file_write") {
      evidenceRevisionParts.push(envelope.id);
      consequentialEnvelopes.push(envelope);
      if (!latestFileWriteIdByPath.has(payload.path)) increment(activityCounts, "file");
      latestFileWriteIdByPath.set(payload.path, envelope.id);
    } else if (payload.type === "error") {
      evidenceRevisionParts.push(envelope.id);
      consequentialEnvelopes.push(envelope);
      increment(activityCounts, "error");
      hasError = true;
      firstErrorEnvelopeId ??= envelope.id;
    } else if (payload.type === "agent_question") {
      evidenceRevisionParts.push(`${envelope.id}:${payload.status}`);
      consequentialEnvelopes.push(envelope);
      increment(activityCounts, "question");
      if (payload.status === "pending") {
        pendingQuestions.set(payload.questionId, envelope.id);
      } else {
        pendingQuestions.delete(payload.questionId);
      }
    } else if (payload.type === "agent_answer") {
      pendingQuestions.delete(payload.questionId);
    } else if (payload.type === "sub_agent") {
      evidenceRevisionParts.push(`${envelope.id}:${payload.kind}`);
      consequentialEnvelopes.push(envelope);
      if (payload.kind === "errored" && !isStoppedSubAgent(payload)) {
        increment(activityCounts, "error");
        hasError = true;
        firstErrorEnvelopeId ??= envelope.id;
      }
    }
  }

  const hasWork =
    consumedEnvelopeIds.length > 0 ||
    draft.hasLifecycle ||
    (draft.statusFromSessionOption &&
      draft.latestStatus !== null &&
      ACTIVE_SESSION_STATUS_FALLBACKS.has(draft.latestStatus));
  if (!hasWork) return null;

  // A newer root user message starts the next turn and supersedes any
  // unanswered question left in this one (for example after Stop or error).
  const pendingQuestionId = draft.endedByNextTurn ? null : (Array.from(pendingQuestions.values()).at(-1) ?? null);
  const status = resolveWorkPreviewStatus({
    latestStatus: draft.latestStatus,
    latestInterruptReason: draft.latestInterruptReason,
    endedByNextTurn: draft.endedByNextTurn,
    completedByAssistant: draft.completedByAssistant,
    hasError,
    hasPendingQuestion: pendingQuestionId !== null,
  });
  const summaryParts = Array.from(activityCounts, ([category, count]) => formatActivitySummaryPart(category, count));
  const collapsedSummaryParts = summaryParts.slice(0, COLLAPSED_ACTIVITY_CATEGORY_LIMIT);
  const overflowCount = Math.max(0, summaryParts.length - collapsedSummaryParts.length);
  const summaryText =
    summaryParts.length === 0
      ? defaultSummaryForStatus(status, draft.latestInterruptReason)
      : [
          ...collapsedSummaryParts,
          ...(overflowCount > 0 ? [`${overflowCount} more ${overflowCount === 1 ? "activity" : "activities"}`] : []),
        ].join(" · ");
  const id = `work-preview:${draft.rootUser.id}`;
  const blockingId = status === "waiting" ? pendingQuestionId : status === "attention" ? firstErrorEnvelopeId : null;
  const narration =
    status === "completed" && draft.hasUserFacingAssistantMessage
      ? null
      : selectSemanticReasoningPreview(draft.narrationInputs);
  const subAgentRuns = buildSubAgentRuns(draft.subAgentRunEnvelopes);
  // A run_agent child is a card with its own status, not unreported background work.
  const runEnvelopeIds = new Set(subAgentRuns.flatMap((run) => run.envelopes.map((envelope) => envelope.id)));
  const reportedBackgroundWork = deriveReportedBackgroundWork(
    runEnvelopeIds.size > 0 ? draft.events.filter((envelope) => !runEnvelopeIds.has(envelope.id)) : draft.events,
    draft.latestStatus,
  );
  const activeBackgroundTaskIds = new Set(reportedBackgroundWork.activeTasks.map((task) => task.envelope.id));
  // A run is one card at its first lifecycle row; its later lifecycle rows are the card's status.
  const foldedRunEnvelopeIds = new Set<string>();
  for (const run of subAgentRuns) {
    let anchored = false;
    for (const envelope of run.envelopes) {
      if (envelope.content.type !== "sub_agent") continue;
      if (anchored) foldedRunEnvelopeIds.add(envelope.id);
      anchored = true;
    }
  }

  return {
    id,
    rootUserEnvelopeId: draft.rootUser.id,
    sessionId: draft.rootUser.sessionId,
    status,
    live:
      status === "working" ||
      (status === "attention" && (draft.latestStatus === "queued" || draft.latestStatus === "running")),
    narration,
    routineGroups: Array.from(routineByCategory, ([category, groupEnvelopes]) => ({
      category,
      count: groupEnvelopes.length,
      envelopes: groupEnvelopes,
    })),
    consequentialEnvelopes: consequentialEnvelopes.filter(
      (envelope) =>
        (envelope.content.type !== "file_write" ||
          latestFileWriteIdByPath.get(envelope.content.path) === envelope.id) &&
        !(
          envelope.content.type === "sub_agent" &&
          envelope.content.kind === "started" &&
          activeBackgroundTaskIds.has(envelope.id)
        ) &&
        !foldedRunEnvelopeIds.has(envelope.id),
    ),
    consumedEnvelopeIds,
    evidenceRevision: evidenceRevisionParts.join("|"),
    summaryText,
    startedAtMs: firstWorkAtMs,
    durationMs:
      isFixedDuration(draft.latestStatus, status) && firstWorkAtMs !== null && lastWorkAtMs !== null
        ? Math.max(0, lastWorkAtMs - firstWorkAtMs)
        : null,
    announcement: buildAnnouncement(id, status, blockingId),
    reportedBackgroundWork,
    subAgentRuns,
  };
}

function isFixedDuration(latestStatus: AgentSessionStatus | null, status: WorkPreviewStatus): boolean {
  return (
    status === "completed" ||
    status === "stopped" ||
    status === "interrupted" ||
    latestStatus === "idle" ||
    latestStatus === "archived" ||
    latestStatus === "interrupted" ||
    latestStatus === "error"
  );
}

function resolveWorkPreviewStatus({
  latestStatus,
  latestInterruptReason,
  endedByNextTurn,
  completedByAssistant,
  hasError,
  hasPendingQuestion,
}: {
  latestStatus: AgentSessionStatus | null;
  latestInterruptReason: AgentInterruptReason | null;
  endedByNextTurn: boolean;
  completedByAssistant: boolean;
  hasError: boolean;
  hasPendingQuestion: boolean;
}): WorkPreviewStatus {
  if (hasPendingQuestion || latestStatus === "awaiting_user") return "waiting";
  if (latestStatus === "error") return "attention";
  // Any named reason is a Studio cut; only a reason-less row is the person's own Stop.
  if (latestStatus === "interrupted") return latestInterruptReason !== null ? "interrupted" : "stopped";
  if (endedByNextTurn || latestStatus === "idle" || latestStatus === "archived") {
    return "completed";
  }
  if (latestStatus === "queued" || latestStatus === "running") {
    return hasError ? "attention" : "working";
  }
  if (completedByAssistant) return "completed";
  if (hasError) return "attention";
  return "working";
}

/** The collapsed summary of a turn Studio cut off, per cut. */
const STUDIO_CUT_SUMMARY: Readonly<Record<AgentInterruptReason, string>> = {
  worker_restart: "Interrupted by a Studio update. If Studio does not continue on its own, send your message again.",
  project_vm_session_limit:
    "Interrupted when the project computer restarted. If Studio does not continue on its own, send your message again.",
  unknown: "Interrupted by Studio. If Studio does not continue on its own, send your message again.",
};

function defaultSummaryForStatus(status: WorkPreviewStatus, interruptReason: AgentInterruptReason | null): string {
  switch (status) {
    case "working":
      return "Getting the work ready";
    case "waiting":
      return "Waiting for your response";
    case "attention":
      return "Review the issue below";
    case "stopped":
      return "Work stopped";
    case "interrupted":
      // Type-only fallback: `interrupted` is resolved only for a row that names its cut.
      return STUDIO_CUT_SUMMARY[interruptReason ?? "unknown"];
    case "completed":
      return "Work completed";
  }
}

function buildAnnouncement(
  previewId: string,
  status: WorkPreviewStatus,
  blockingEventId: string | null,
): WorkPreviewAnnouncement {
  const stateText = statusLabel(status);
  const blockingText =
    blockingEventId === null ? null : status === "waiting" ? "A question needs your response." : null;
  return {
    stateKey: `${previewId}:${status}`,
    stateText,
    blockingText,
    blockingEventId,
  };
}

function statusLabel(status: WorkPreviewStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "waiting":
      return "Waiting for you";
    case "attention":
      return "";
    case "stopped":
      return "Stopped";
    case "interrupted":
      return "Interrupted";
    case "completed":
      return "Completed";
  }
}

/** Display names of the apps attached to one user message, keyed by runtime server key. */
function mentionedAppNames(envelope: AgentEventEnvelope): ReadonlyMap<string, string> | undefined {
  const payload = envelope.content;
  if (payload.type !== "message" || payload.role !== "user" || !payload.apps?.length) return undefined;
  return new Map(payload.apps.map((app) => [installedAppServerKey(app.slug), app.displayName]));
}

/** Every app the user attached anywhere in a transcript, keyed by runtime server key. */
export function collectMentionedAppNames(envelopes: readonly AgentEventEnvelope[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const envelope of envelopes) {
    for (const [serverKey, displayName] of mentionedAppNames(envelope) ?? []) names.set(serverKey, displayName);
  }
  return names;
}

/** App calls count per app, not per tool, so one busy app cannot fill every collapsed slot. */
/** Whether a connected-app call names the same app(s) as the activity row right before it. */
function continuesConnectedAppRow(previous: AgentEventEnvelope | undefined, toolName: string, input: unknown): boolean {
  const current = describeConnectedAppTool(toolName, input);
  if (!current || previous?.content.type !== "tool_use") return false;
  return describeConnectedAppTool(previous.content.toolName, previous.content.input)?.label === current.label;
}

function toolSummaryKey(category: ToolActivityCategory, appLabel: string | undefined): string {
  if (appLabel !== undefined) return `${APP_SUMMARY_KEY_PREFIX}${appLabel}`;
  return SUMMARY_CATEGORY_KEYS.has(category) ? category : OTHER_TOOLS_SUMMARY_KEY;
}

/**
 * The turn Summary's plain words for a run of tool calls ("Reviewed 5 files · Ran 2 commands"), from calls per
 * tool name. A collapsed history row has only these counts, so it reads the same as the live Summary does.
 */
export function summarizeToolCalls(
  calls: readonly { name: string; count: number }[],
  limit = COLLAPSED_ACTIVITY_CATEGORY_LIMIT,
): string {
  const counts = new Map<string, number>();
  for (const { name, count } of calls) {
    const normalized = normalizeToolActivity(name);
    const key = toolSummaryKey(normalized.category, normalized.appLabel);
    counts.set(key, (counts.get(key) ?? 0) + (normalized.appLookup ? 0 : count));
  }
  const parts = Array.from(counts, ([category, count]) => formatActivitySummaryPart(category, count));
  const shown = parts.slice(0, limit);
  const more = parts.length - shown.length;
  return [...shown, ...(more > 0 ? [`${more} more ${more === 1 ? "activity" : "activities"}`] : [])].join(" · ");
}

function formatActivitySummaryPart(category: string, count: number): string {
  if (category.startsWith(APP_SUMMARY_KEY_PREFIX)) {
    const label = category.slice(APP_SUMMARY_KEY_PREFIX.length);
    // Zero real calls means the turn only looked up the app's tools.
    if (count === 0) return `Checked ${label}`;
    return count > 1 ? `Used ${label} ×${count}` : `Used ${label}`;
  }
  switch (category) {
    case "read":
      return `Reviewed ${count} ${count === 1 ? "file" : "files"}`;
    case "search":
      return `Searched the project ${count} ${count === 1 ? "time" : "times"}`;
    case "fetch":
      return `Read ${count} ${count === 1 ? "reference" : "references"}`;
    case "glob":
      return `Scanned files ${count} ${count === 1 ? "time" : "times"}`;
    case "command":
      return `Ran ${count} ${count === 1 ? "command" : "commands"}`;
    case "write":
      return `Made ${count} ${count === 1 ? "change" : "changes"}`;
    case "question":
      return `Asked ${count} ${count === 1 ? "question" : "questions"}`;
    case "confirmation":
      return `Requested ${count} ${count === 1 ? "confirmation" : "confirmations"}`;
    case "asset":
      return `Created ${count} ${count === 1 ? "asset" : "assets"}`;
    case "file":
      return `Updated ${count} ${count === 1 ? "file" : "files"}`;
    case "error":
      return `Encountered ${count} ${count === 1 ? "error" : "errors"}`;
    default:
      return `Used ${count} other ${count === 1 ? "tool" : "tools"}`;
  }
}

function increment(counts: Map<string, number>, category: string): void {
  counts.set(category, (counts.get(category) ?? 0) + 1);
}

function parseEnvelopeTime(envelope: AgentEventEnvelope): number | null {
  const value = Date.parse(envelope.createdAt);
  return Number.isFinite(value) ? value : null;
}

function hasSubagentId(envelope: AgentEventEnvelope): boolean {
  return subagentIdOf(envelope) !== null;
}

function subagentIdOf(envelope: AgentEventEnvelope): string | null {
  if (typeof envelope.subagentId === "string" && envelope.subagentId.trim().length > 0) return envelope.subagentId;
  const payload = envelope.content;
  return "subagentId" in payload && typeof payload.subagentId === "string" && payload.subagentId.trim().length > 0
    ? payload.subagentId
    : null;
}
