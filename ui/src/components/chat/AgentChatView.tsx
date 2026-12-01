import { ArrowLeftRight } from "lucide-react";
import { memo, type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { subAgentStatusText } from "@/lib/sub-agent-status";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  AgentModelId,
  AgentSessionStatus,
  PromptAttachment,
  SendMessageVideoContext,
} from "../../api/agent-session";
import type { Comment } from "../../api/types";
import type { ChatFileOpenOptions, PendingFileOpenState } from "../../hooks/use-trusted-preview-selection";
import { agentFusionModelLabel, buildAgentFusionParticipants } from "../../lib/agent-fusion-ui";
import {
  buildAssistantImagePreviewMap,
  buildImageToolResultMap,
  type GeneratedImagePreview,
  getGeneratedImagePreview,
  getImagegenToolResultWorkspacePaths,
} from "../../lib/agent-image-previews";
import { buildAgentRunStats } from "../../lib/agent-run-stats";
import type { AgentSessionDisplayState } from "../../lib/agent-session-display-state";
import { type AgentSessionTimeline, buildAgentSessionTimeline } from "../../lib/agent-session-timeline";
import {
  type AgentPlan,
  buildTurnAgentPlans,
  isPlanningToolName,
  latestTurnPlan,
  planForEnvelope,
} from "../../lib/agent-task-plan";
import { groupAgentTranscript, shouldAutoOpenActivityGroup } from "../../lib/agent-transcript-groups";
import { isTranscriptRenderableEnvelope } from "../../lib/agent-transcript-visibility";
import { isTransientWorkspaceFile } from "../../lib/agent-workspace-files";
import { dayBreaks } from "../../lib/chat-day-label";
import { activeTurnStartSeq, firstFileWriteSeqByPath } from "../../lib/chat-file-link-readiness";
import { CHAT_CHECKPOINT_DATA_ATTRIBUTE } from "../../lib/chat-message-checkpoints";
import { CHAT_SEARCH_BODY_DATA_ATTRIBUTE, CONVERSATION_ITEM_ID_DATA_ATTRIBUTE } from "../../lib/chat-search";
import { CHAT_READING_ANCHOR_DATA_ATTRIBUTE } from "../../lib/chat-tail-follow";
import { buildContextCompactionReceipts, type ContextCompactionReceiptEstimate } from "../../lib/context-window-stats";
import { displayAgentName, displayPaths, nameTranscriptAgents } from "../../lib/display-paths";
import { deriveInstantReadBootView, instantReadKey, shouldShowPendingAssistant } from "../../lib/instant-read-boot";
import { latestAssistantModel } from "../../lib/live-activity";
import { authorDisplayName, isDetachedAuthor } from "../../lib/message-author";
import {
  collectWorkPreviewActivity,
  groupMobileActivityRows,
  isMobileToolActivity,
  liveActivityGroupIndex,
  liveCardShowsPlan,
  workPreviewActivityStatus,
} from "../../lib/mobile-tool-activity";
import type { OpenQuestion } from "../../lib/open-question";
import { isProjectChatDeliveryInput } from "../../lib/project-chats";
import { drawsProviderAuthFailureCard } from "../../lib/provider-auth-failure";
import { projectReasoningPreview } from "../../lib/reasoning-preview";
import { assistantAvatarModel } from "../../lib/runtime-model-label";
import { isPreparingProjectComputer } from "../../lib/runtime-preparation";
import { isSessionFileEditTerminal } from "../../lib/session-file-edit";
import { supersededEnvelopeErrorIds } from "../../lib/superseded-agent-errors";
import type { TaskConversationAccessLossHandler } from "../../lib/task-conversation-access-loss";
import { collectMentionedAppNames, type TurnWorkPreview as TurnWorkPreviewState } from "../../lib/turn-work-preview";
import {
  selectEnvelopes,
  selectInstantReadDeliveries,
  selectSentRequests,
  selectStreamingMessages,
  useChatSessionStore,
} from "../../stores/chat-session-store";
import { buildCommentChatSets, type CommentChatSet, useCommentSeenStore } from "../../stores/comment-seen-store";
import { useCommentStore } from "../../stores/comment-store";
import { YourBriefSummary } from "../brief-planner/YourBriefSummary";
import { CommentSetCard } from "../comments/CommentSetCard";
import { ExternalMessageVia } from "../connect/ExternalOriginBadge";
import { ContextCompactionReceipt } from "../prompt/ContextCompactionReceipt";
import { Skeleton, useIsMobile } from "../ui";
import { ActivityGroup } from "./ActivityGroup";
import { AgentFusionActivityTimeline } from "./AgentFusionActivityTimeline";
import { AgentPostNotice } from "./AgentPostNotice";
import { filterActiveOverlayEnvelopes } from "./active-overlay-envelopes";
import type { AgentErrorRetryContext, AgentErrorRetrySent } from "./agent-error-retry";
import { AssistantMarkdown, AssistantMarkdownProviders, type WorkspaceTargetKind } from "./assistant-markdown";
import { ChatDayDivider } from "./chat-day-divider";
import {
  AssistantMessageIdentity,
  type ChatMessageUser,
  isSameUser,
  labelForUserMessage,
  MessageAvatar,
  userForMessage,
} from "./chat-message-avatar";
import { ASSISTANT_PROSE_CLASS, ChatMessageBubble, ChatMessageIdentity } from "./chat-message-parts";
import { useDesktopSummaryDock } from "./DesktopReasoningWorkspace";
import { DesktopTurnWorkPreview } from "./DesktopTurnWorkPreview";
import { FileWriteCard } from "./FileWriteCard";
import { GeneratedImagePreviewCard } from "./GeneratedImagePreviewCard";
import { InstantReadBoot, InstantReadMessage } from "./InstantReadBoot";
import { MessageCopyButton } from "./MessageActions";
import { MessageRecapSlot } from "./MessageRecap";
import { presentMobileActivityRows } from "./MobileToolActivity";
import { ChatMessageFrame } from "./message/ChatMessage";
import { PendingAssistantRow } from "./PendingAssistantRow";
import { ProviderAuthFailureCard } from "./ProviderAuthTranscriptCards";
import { ProviderErrorMessage } from "./ProviderErrorMessage";
import { ProviderReconnectTail } from "./ProviderReconnectTail";
import { QuestionCard } from "./QuestionCard";
import { RouteProvenanceNotice } from "./RouteProvenanceNotice";
import { RunningStatus } from "./RunningStatus";
import { CoveredFileGate, ResultCoveredFilesContext } from "./result-card/CoveredFileGate";
import { MessageResultSlot } from "./result-card/MessageResultSlot";
import { useLiveResultCards } from "./result-card/use-live-result-cards";
import { StudioContinuationNote } from "./StudioContinuationNote";
import { renderWithSubAgentRuns } from "./SubAgentRunCard";
import { MessageSettlementNotice } from "./settlement-notice-context";
import { TaskVmRecoveryTail } from "./TaskVmRecoveryNotice";
import { ThinkingBlock } from "./ThinkingBlock";
import { TodoListCard } from "./TodoListCard";
import { ToolUseCard } from "./ToolUseCard";
import { TrialStopNote } from "./TrialStopNote";
import { WorkPreviewAnnouncer } from "./TurnWorkPreview";
import {
  mergeSequencedTimelineRows,
  placeTurnActivityLast,
  type TurnRowPart,
  timelineRowGap,
  timelineTurnPart,
  trailingTurnCardIndex,
} from "./timeline-row-helpers";
import { TrialStartedNote } from "./trial-started-notice-context";
import { MessageUsedApps } from "./UsedAppIcons";
import { UserMessageContent } from "./UserMessageContent";

export type { AssistantMarkdownFileReadiness, WorkspaceTargetKind } from "./assistant-markdown";
export { AssistantMarkdown, renderSafeMarkdownNode } from "./assistant-markdown";

/**
 * v2 chat scroller — renders the envelope stream of the active session.
 *
 * Layout: vertical list, newest at the bottom. Per-envelope-type
 * rendering:
 *   - user message       → right-aligned bubble
 *   - assistant message  → left-aligned bubble
 *   - thinking           → ThinkingBlock (inline narration)
 *   - tool_use           → ToolUseCard with paired tool_result
 *   - file_write         → FileWriteCard
 *   - sub_agent          → compact one-liner
 *   - lifecycle          → summary/header state only, not transcript rows
 *   - error              → centered status line
 */

interface AgentChatViewProps {
  /** When the last durable history row above this view was written, so day dividers continue it. */
  previousCreatedAt?: string | null;
  /**
   * The one resolved agent status, owned by `resolveAgentSessionDisplayState`
   * and supplied by the page. Required, and never re-derived here: the header
   * badge, the transcript, and the Retry/Reset controls all read this same
   * object, so they cannot disagree about whether the agent is working.
   */
  displayState: AgentSessionDisplayState;
  /** Page-owned projection; keeps the hot-path derivation single and shared with scroll semantics. */
  workPreviews: readonly TurnWorkPreviewState[];
  /** Click handler when a file_write card is clicked. */
  onFileClick?: (path: string, options?: ChatFileOpenOptions) => void;
  pendingFileOpen?: PendingFileOpenState;
  onFolderClick?: (path: string) => void;
  workspaceTargetKind?: (path: string) => WorkspaceTargetKind;
  onImageAnnotated?: (result: { sourceFile: File; maskFile: File | null }) => void;
  onLocateComment?: (commentId: string) => void;
  currentUser?: ChatMessageUser | null;
  fallbackModel: AgentModelId;
  canEditTask: boolean;
  /**
   * True while a known session's history is still replaying over SSE. Shows a
   * loading skeleton while the chat store remains empty until `replay_complete`.
   */
  loading?: boolean;
  /** True until SSE history replay completes, including warm-cache replay. */
  announcementReplayActive?: boolean;
  /**
   * True while a manual `/compact` request is in flight. Renders a transient
   * "Compacting context" activity row at the tail of the transcript so the user
   * sees the work happening — like the live "Generating" status — instead of a
   * frozen chat until the persisted `compact_boundary` ("Context compacted")
   * divider arrives over SSE. Ephemeral by design: cleared when the request
   * resolves, never persisted.
   */
  compacting?: boolean;
  /** Task id — drives the feedback-set cards woven into the timeline. */
  taskId?: string;
  /** Open a feedback set: jump the preview to its version + enter comment mode. */
  onOpenCommentSet?: (version: number, firstCommentId: string) => void;
  /** Render only transient active-session activity below the durable task timeline. */
  activeOverlaysOnly?: boolean;
  /** Persisted task DTO ids already rendered above; suppress their duplicate plan overlays. */
  durableEnvelopeIds?: ReadonlySet<string>;
  onAccessLoss?: TaskConversationAccessLossHandler;
  onResetMessage?: (sessionId: string, messageId: string) => Promise<void>;
  /** Reconnect the page/store to the same or fresh session returned by Retry. */
  onRetrySent?: (result: AgentErrorRetrySent) => void;
  /** The project's computer is starting (`project_computer_status`): the pending row says so. */
  projectComputerStarting?: boolean;
  /**
   * The question still waiting on the user. It renders once, as the chat's last
   * row: the agent can keep writing below where it asked, and a long turn pages
   * the ask out of its work preview. The durable history leaves this row to us.
   */
  openQuestion?: OpenQuestion | null;
}

interface ToolResultEntry {
  output: unknown;
  isError: boolean;
}

interface RootRetryPrompt {
  content: string;
  attachments: PromptAttachment[];
  skillIds: string[];
  skillPlacements: Array<{ skillId: string; insertAt: number }>;
  videoContext?: SendMessageVideoContext;
}
const QUESTION_TOOL_NAME = "mcp__somic_user__ask_user_question";

const EMPTY_COMMENTS: readonly Comment[] = [];
const EMPTY_SETS: readonly CommentChatSet[] = [];
const EMPTY_ENVELOPE_IDS: ReadonlySet<string> = new Set();

interface TimelineRow {
  activityEnvelopes?: readonly AgentEventEnvelope[];
  activitySessionStatus?: AgentSessionStatus | null;
  activityReportedBackgroundWork?: TurnWorkPreviewState["reportedBackgroundWork"];
  key: string;
  kind: "activity" | "message" | "comment-set";
  content: ReactElement;
  animate: boolean;
  /** Epoch ms used to weave feedback-set cards into the transcript by time. */
  sortMs: number;
  turnPart?: TurnRowPart | undefined;
}

export function AgentChatView({
  projectComputerStarting = false,
  displayState,
  currentUser,
  fallbackModel,
  canEditTask,
  workPreviews,
  onFileClick,
  pendingFileOpen = null,
  onFolderClick,
  workspaceTargetKind,
  onImageAnnotated,
  onLocateComment,
  loading = false,
  announcementReplayActive = false,
  compacting = false,
  taskId,
  onOpenCommentSet,
  activeOverlaysOnly = false,
  durableEnvelopeIds,
  onAccessLoss,
  onResetMessage,
  onRetrySent,
  previousCreatedAt = null,
  openQuestion = null,
}: AgentChatViewProps): ReactElement {
  const isMobile = useIsMobile();
  const summaryDock = useDesktopSummaryDock();
  const sessionEnvelopes = useChatSessionStore(selectEnvelopes);
  const workPreviewRootUserIds = useMemo(
    () => new Set(workPreviews.map((preview) => preview.rootUserEnvelopeId)),
    [workPreviews],
  );
  const envelopes = useMemo(() => {
    const durableIds = durableEnvelopeIds ?? EMPTY_ENVELOPE_IDS;
    // The loaded history already draws these rows (a settled chat's replay window included).
    const live =
      durableIds.size > 0 ? sessionEnvelopes.filter((envelope) => !durableIds.has(envelope.id)) : sessionEnvelopes;
    if (!activeOverlaysOnly) return live;
    const overlayIds = new Set(
      filterActiveOverlayEnvelopes(sessionEnvelopes, durableIds).map((envelope) => envelope.id),
    );
    return live.filter((envelope) => overlayIds.has(envelope.id) || workPreviewRootUserIds.has(envelope.id));
  }, [activeOverlaysOnly, durableEnvelopeIds, sessionEnvelopes, workPreviewRootUserIds]);
  const sessionStatus = displayState.status;
  const instantReadDeliveries = useChatSessionStore(selectInstantReadDeliveries);
  const sentRequests = useChatSessionStore(selectSentRequests);
  const hasStreamingMessages = useChatSessionStore((state) => state.streamingMessages.size > 0);
  // Pin the moment compaction started so the activity row can tick its elapsed
  // time, and clear it once the request resolves (compacting flips back false).
  const [compactingStartedAt, setCompactingStartedAt] = useState<number | null>(null);
  useEffect(() => {
    setCompactingStartedAt(compacting ? (prev) => prev ?? Date.now() : null);
  }, [compacting]);
  const timeline = useMemo(() => buildAgentSessionTimeline(envelopes), [envelopes]);
  const supersededErrorIds = useMemo(() => supersededEnvelopeErrorIds(envelopes), [envelopes]);
  const firstFileWriteSeqs = useMemo(() => firstFileWriteSeqByPath(envelopes), [envelopes]);
  const turnStartSeq = useMemo(
    () => activeTurnStartSeq(sessionEnvelopes, isSessionFileEditTerminal(sessionStatus)),
    [sessionEnvelopes, sessionStatus],
  );
  const runStats = useMemo(() => buildAgentRunStats(envelopes, timeline), [envelopes, timeline]);
  const waitingForVisibleAgentProgress = useMemo(
    () => !hasStreamingMessages && shouldShowPendingAssistant(envelopes, sessionStatus),
    [envelopes, hasStreamingMessages, sessionStatus],
  );
  const instantReadBootView = useMemo(
    () =>
      deriveInstantReadBootView({
        envelopes: sessionEnvelopes,
        isPending: waitingForVisibleAgentProgress,
        nowMs: Date.now(),
      }),
    [sessionEnvelopes, waitingForVisibleAgentProgress],
  );
  const instantReadDelivery = instantReadBootView
    ? instantReadDeliveries.get(instantReadKey(instantReadBootView.sessionId, instantReadBootView.turnId))
    : undefined;
  const durableInstantReadOwned =
    activeOverlaysOnly &&
    instantReadBootView !== null &&
    instantReadBootView.isCurrentTurn &&
    durableEnvelopeIds?.has(instantReadBootView.envelopeId) === true;
  const liveInstantRead =
    !durableInstantReadOwned &&
    waitingForVisibleAgentProgress &&
    instantReadBootView?.isCurrentTurn === true &&
    instantReadDelivery?.origin === "live" &&
    instantReadDelivery.dismissed === false &&
    instantReadDelivery.envelopeId === instantReadBootView.envelopeId
      ? instantReadBootView
      : null;
  const visibleWorkPreviews = useMemo(
    () =>
      liveInstantRead
        ? workPreviews.filter((preview) => preview.rootUserEnvelopeId !== liveInstantRead.turnId)
        : workPreviews,
    [liveInstantRead, workPreviews],
  );
  const workPreviewByAnchorId = useMemo(() => {
    const anchors = new Map(visibleWorkPreviews.map((preview) => [preview.rootUserEnvelopeId, preview]));
    if (isMobile) return anchors;
    // An introductory assistant reply belongs before the desktop work control.
    // Only move past an immediate normal reply, before any activity has begun.
    for (let index = 0; index < envelopes.length - 1; index++) {
      const root = envelopes[index];
      const next = envelopes[index + 1];
      if (root?.content.type !== "message" || root.content.role !== "user") continue;
      const preview = anchors.get(root.id);
      if (!preview?.live || next?.subagentId || next?.content.type !== "message" || next.content.role !== "assistant")
        continue;
      anchors.delete(preview.rootUserEnvelopeId);
      anchors.set(next.id, preview);
    }
    return anchors;
  }, [envelopes, isMobile, visibleWorkPreviews]);
  const consumedWorkEnvelopeIds = useMemo(
    () => new Set(visibleWorkPreviews.flatMap((preview) => preview.consumedEnvelopeIds)),
    [visibleWorkPreviews],
  );
  const transcriptRows = useMemo(
    () => groupAgentTranscript(envelopes.filter((envelope) => !consumedWorkEnvelopeIds.has(envelope.id))),
    [consumedWorkEnvelopeIds, envelopes],
  );
  const rootPromptByMessageId = useMemo(() => {
    const byId = new Map<string, RootRetryPrompt>();
    for (const envelope of envelopes) {
      const payload = envelope.content;
      if (payload.type === "message" && payload.role === "user" && !envelope.subagentId) {
        byId.set(envelope.id, {
          content: payload.text,
          attachments: payload.attachments ?? [],
          skillIds: payload.skills?.map((skill) => skill.id) ?? [],
          skillPlacements:
            payload.skills?.flatMap((skill) =>
              skill.insertAt === undefined ? [] : [{ skillId: skill.id, insertAt: skill.insertAt }],
            ) ?? [],
          ...(payload.videoContext ? { videoContext: payload.videoContext } : {}),
        });
      }
    }
    return byId;
  }, [envelopes]);
  const imageTranscriptRows = useMemo(() => groupAgentTranscript(envelopes), [envelopes]);
  const latestWorkAnnouncement = visibleWorkPreviews.at(-1)?.announcement ?? null;
  const [replayAnnouncementBaselinePending, setReplayAnnouncementBaselinePending] = useState(announcementReplayActive);
  useEffect(() => {
    if (announcementReplayActive) {
      setReplayAnnouncementBaselinePending(true);
      return;
    }
    if (!replayAnnouncementBaselinePending) return;

    let secondFrame: number | null = null;
    const firstFrame = window.requestAnimationFrame(() => {
      if (latestWorkAnnouncement) {
        setReplayAnnouncementBaselinePending(false);
        return;
      }
      // Replay-complete state can precede the page-owned projection by one
      // frame. Keep the live region seeded through that projection commit.
      secondFrame = window.requestAnimationFrame(() => setReplayAnnouncementBaselinePending(false));
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) window.cancelAnimationFrame(secondFrame);
    };
  }, [announcementReplayActive, latestWorkAnnouncement, replayAnnouncementBaselinePending]);
  // Memoized: every transcript row takes it, and a fresh object would re-render them all.
  const errorRetryContext = useMemo(
    () => (canEditTask && taskId && onRetrySent ? { onRetrySent } : null),
    [canEditTask, onRetrySent, taskId],
  );
  const latestUserEnvelope = [...envelopes]
    .reverse()
    .find((envelope) => envelope.content.type === "message" && envelope.content.role === "user");
  const pendingStartedAtMs = latestUserEnvelope ? (sentRequests.get(latestUserEnvelope.id)?.sentAtMs ?? null) : null;
  const preparingProjectComputer =
    useMemo(() => isPreparingProjectComputer(sessionEnvelopes), [sessionEnvelopes]) || projectComputerStarting;
  const showPendingAssistant =
    !durableInstantReadOwned &&
    waitingForVisibleAgentProgress &&
    (visibleWorkPreviews.length === 0 || liveInstantRead !== null);
  const staticInstantReadEnvelopeId =
    instantReadBootView && liveInstantRead === null ? instantReadBootView.envelopeId : null;

  // Feedback-set cards woven into the timeline (teammate comments, grouped per
  // generation + sitting). Only when the host wired the open handler.
  const commentsForTask = useCommentStore((s) => (taskId ? (s.comments[taskId] ?? EMPTY_COMMENTS) : EMPTY_COMMENTS));
  const commentSeenIso = useCommentSeenStore((s) => (taskId ? s.seenAt[taskId] : undefined));
  const commentSets = useMemo(
    () =>
      taskId && onOpenCommentSet
        ? buildCommentChatSets(commentsForTask, currentUser?.id ?? null, currentUser?.name ?? null, commentSeenIso)
        : EMPTY_SETS,
    [taskId, onOpenCommentSet, commentsForTask, currentUser?.id, currentUser?.name, commentSeenIso],
  );

  const toolResults = useMemo(() => buildImageToolResultMap(envelopes), [envelopes]);
  // Keyed by content, not by `envelopes`: a new map on every streamed event would
  // change the context value and re-render every ToolUseCard.
  const installedAppNamesKey = useMemo(() => JSON.stringify([...collectMentionedAppNames(envelopes)]), [envelopes]);
  const installedAppNames = useMemo(
    () => new Map<string, string>(JSON.parse(installedAppNamesKey) as [string, string][]),
    [installedAppNamesKey],
  );
  const answersByQuestionId = useMemo(() => {
    const m = new Map<string, Extract<AgentEventPayload, { type: "agent_answer" }>>();
    for (const e of envelopes) {
      if (e.content.type === "agent_answer") m.set(e.content.questionId, e.content);
    }
    return m;
  }, [envelopes]);

  const agentNames = useMemo(() => nameTranscriptAgents(envelopes), [envelopes]);

  // Planning tools (legacy `TodoWrite`, the 0.3.x `TaskCreate`/`TaskUpdate`
  // pair, or Studio Plan MCP) stream multiple tool_use envelopes, but the live
  // turn renders exactly ONE TodoListCard at the transcript tail. All planning
  // envelopes for that turn fold into that card so later reasoning stays above
  // it. Completed turns keep that same card visible beside the turn as history,
  // not inside the collapsed Behind the scenes disclosure.
  const turnPlans = useMemo(() => buildTurnAgentPlans(envelopes, toolResults), [envelopes, toolResults]);
  const plan = latestTurnPlan(turnPlans);
  const liveModel = useMemo(() => latestAssistantModel(envelopes) ?? fallbackModel, [envelopes, fallbackModel]);
  const showActivePlan = !runStats.isTerminal && plan.todos.length > 0;
  const assistantImagePreviewsById = useMemo(
    () => buildAssistantImagePreviewMap(imageTranscriptRows, toolResults, timeline),
    [imageTranscriptRows, toolResults, timeline],
  );
  const generatedImageWorkspacePaths = useMemo(
    () => getImagegenToolResultWorkspacePaths(envelopes, toolResults),
    [envelopes, toolResults],
  );
  const compactionReceiptsBySeq = useMemo(
    () => new Map(buildContextCompactionReceipts(envelopes).map((receipt) => [receipt.boundarySeq, receipt])),
    [envelopes],
  );
  // A drawn result card replaces the live rows of the files it shows.
  const coveredFiles = useLiveResultCards(taskId, envelopes, generatedImageWorkspacePaths);

  const previewActivity = useMemo(
    () => collectWorkPreviewActivity(sessionEnvelopes, workPreviews),
    [sessionEnvelopes, workPreviews],
  );
  const renderWorkEnvelope = (workEnvelope: AgentEventEnvelope): ReactElement | null => {
    if (
      showActivePlan &&
      workEnvelope.content.type === "tool_use" &&
      isPlanningToolName(workEnvelope.content.toolName) &&
      turnPlans.turnIdByEnvelopeId.get(workEnvelope.id) === turnPlans.latestTurnId
    ) {
      return null;
    }
    if (workEnvelope.content.type === "error" && supersededErrorIds.has(workEnvelope.id)) return null;
    if (workEnvelope.id === openQuestion?.id) return null;
    return renderEnvelope(
      workEnvelope,
      toolResults,
      answersByQuestionId,
      timeline,
      planForEnvelope(turnPlans, workEnvelope.id),
      onFileClick,
      onFolderClick,
      onImageAnnotated,
      onLocateComment,
      currentUser,
      fallbackModel,
      assistantImagePreviewsById.get(workEnvelope.id),
      generatedImageWorkspacePaths,
      taskId,
      compactionReceiptsBySeq.get(workEnvelope.seq),
      canEditTask,
      sessionStatus,
      onAccessLoss,
      onResetMessage,
      errorRetryContext,
      workEnvelope.parentId ? rootPromptByMessageId.get(workEnvelope.parentId) : undefined,
      agentNames,
    );
  };

  const renderedRows = transcriptRows
    .flatMap((row, rowIndex) => {
      const entries: Array<{
        key: string;
        kind: "activity" | "message";
        activityEnvelopes?: readonly AgentEventEnvelope[];
        activitySessionStatus?: AgentSessionStatus | null;
        activityReportedBackgroundWork?: TurnWorkPreviewState["reportedBackgroundWork"];
        content: ReactElement;
        animate: boolean;
        sortMs: number;
        turnPart?: TurnRowPart | undefined;
      }> = [];
      const rowPlan =
        row.kind === "activity"
          ? planForEnvelope(turnPlans, row.envelopes[0]?.id ?? "")
          : planForEnvelope(turnPlans, row.envelope.id);
      const shouldSuppressHistoricalPlan =
        showActivePlan &&
        row.kind === "activity" &&
        plan.firstEnvelopeId !== null &&
        row.envelopes.some((envelope) => envelope.id === plan.firstEnvelopeId);
      const content =
        activeOverlaysOnly &&
        row.kind === "envelope" &&
        row.envelope.content.type === "message" &&
        row.envelope.content.role === "user" ? null : row.kind === "activity" ? (
          <ActivityGroup
            key={`agent:${row.id}`}
            summary={row.summary}
            autoOpen={shouldAutoOpenActivityGroup({
              rowIndex,
              rowCount: transcriptRows.length,
              summary: row.summary,
              isRunTerminal: runStats.isTerminal,
            })}
            renderContent={() =>
              renderActivityContent({
                envelopes: row.envelopes,
                toolResults,
                answersByQuestionId,
                timeline,
                plan: rowPlan,
                onFileClick,
                onFolderClick,
                onImageAnnotated,
                onLocateComment,
                currentUser,
                fallbackModel,
                assistantImagePreviewsById,
                generatedImageWorkspacePaths,
                compactionReceiptsBySeq,
                taskId,
                suppressPlanningTools: shouldSuppressHistoricalPlan,
                supersededErrorIds,
                canEditTask,
                sessionStatus,
                onAccessLoss,
                onResetMessage,
                errorRetryContext,
              })
            }
          />
        ) : row.envelope.content.type === "boot_note" ? (
          row.envelope.id === staticInstantReadEnvelopeId ? (
            // A contents box names the store item for the chat's search without changing the layout.
            <div
              key={`agent:${row.envelope.id}`}
              className="contents"
              {...{ [CONVERSATION_ITEM_ID_DATA_ATTRIBUTE]: row.envelope.id }}
            >
              <InstantReadMessage text={row.envelope.content.text} createdAt={row.envelope.createdAt} />
            </div>
          ) : null
        ) : (row.envelope.content.type === "error" && supersededErrorIds.has(row.envelope.id)) ||
          row.envelope.id === openQuestion?.id ? null : isTranscriptRenderableEnvelope(row.envelope) ? (
          <TranscriptEnvelope
            key={row.envelope.id}
            envelope={row.envelope}
            toolResults={toolResults}
            answersByQuestionId={answersByQuestionId}
            timeline={timeline}
            plan={rowPlan}
            onFileClick={onFileClick}
            onFolderClick={onFolderClick}
            onImageAnnotated={onImageAnnotated}
            onLocateComment={onLocateComment}
            currentUser={currentUser}
            fallbackModel={fallbackModel}
            generatedImagePreviews={assistantImagePreviewsById.get(row.envelope.id)}
            generatedImageWorkspacePaths={generatedImageWorkspacePaths}
            taskId={taskId}
            compactionReceipt={compactionReceiptsBySeq.get(row.envelope.seq)}
            canEditTask={canEditTask}
            sessionStatus={sessionStatus}
            onAccessLoss={onAccessLoss}
            onResetMessage={onResetMessage}
            errorRetryContext={errorRetryContext}
            originalPrompt={row.envelope.parentId ? rootPromptByMessageId.get(row.envelope.parentId) : undefined}
            agentNames={agentNames}
          />
        ) : null;
      const timeSource =
        row.kind === "activity" ? row.envelopes[row.envelopes.length - 1]?.createdAt : row.envelope.createdAt;
      const sortMs = Date.parse(timeSource ?? "");
      const normalizedSortMs = Number.isFinite(sortMs) ? sortMs : 0;
      if (content) {
        entries.push({
          key: row.kind === "activity" ? row.id : row.envelope.id,
          kind: row.kind === "activity" ? "activity" : "message",
          content,
          animate: row.kind === "activity" || row.envelope.content.type !== "boot_note",
          turnPart:
            row.kind === "activity"
              ? "activity"
              : timelineTurnPart(row.envelope.content, isMobileToolActivity(row.envelope)),
          ...(row.kind === "activity"
            ? { activityEnvelopes: row.envelopes }
            : isMobileToolActivity(row.envelope)
              ? { activityEnvelopes: [row.envelope] }
              : {}),
          sortMs: normalizedSortMs,
        });
      }

      if (row.kind === "envelope") {
        const previewAnchorId =
          row.envelope.content.type === "boot_note"
            ? row.envelope.content.turnId
            : row.envelope.id === instantReadBootView?.turnId
              ? null
              : row.envelope.id;
        const preview = previewAnchorId ? workPreviewByAnchorId.get(previewAnchorId) : undefined;
        if (preview) {
          const activitySessionStatus = workPreviewActivityStatus(preview, sessionStatus);
          entries.push({
            activityEnvelopes: previewActivity.get(preview.id) ?? [],
            activitySessionStatus,
            activityReportedBackgroundWork: preview.reportedBackgroundWork,
            key: preview.id,
            kind: "activity",
            animate: true,
            turnPart: "work-preview",
            sortMs: normalizedSortMs + 1,
            content: (
              <DesktopTurnWorkPreview
                afterAssistantMessage={
                  row.envelope.content.type === "message" && row.envelope.content.role === "assistant"
                }
                activityEnvelopes={previewActivity.get(preview.id) ?? []}
                activitySessionStatus={activitySessionStatus}
                key={preview.id}
                preview={preview}
                ContentRenderer={AssistantMarkdown}
                onFileClick={onFileClick}
                renderEnvelope={renderWorkEnvelope}
                showReportedBackgroundWork={!isMobile}
                livePlan={preview.live && showActivePlan ? plan : null}
                liveModel={preview.live ? liveModel : undefined}
              />
            ),
          });
        }
      }
      return entries;
    })
    .filter((entry) => entry.content !== null);

  // Weave the feedback-set cards into the transcript by time, so an older set
  // sits next to the generation it commented on (the click jumps there).
  const commentSetRows: TimelineRow[] = commentSets.map((set) => ({
    key: `set:${set.key}`,
    kind: "comment-set",
    animate: true,
    sortMs: set.sortMs,
    content: <CommentSetCard set={set} onOpen={() => onOpenCommentSet?.(set.version, set.firstCommentId)} />,
  }));
  // Phones show each turn's reasoning card as the turn's last row; desktop keeps it at the turn's start.
  const timelineRows = mergeSequencedTimelineRows(
    isMobile ? placeTurnActivityLast(renderedRows) : renderedRows,
    commentSetRows,
  );
  const presentedRows = isMobile
    ? presentMobileActivityRows(
        timelineRows,
        sessionStatus,
        renderWorkEnvelope,
        showActivePlan ? plan : null,
        liveModel,
      )
    : timelineRows;
  const planInLiveCard = liveCardShowsPlan({
    showActivePlan,
    isMobile,
    mobileLiveGroupIndex: isMobile ? liveActivityGroupIndex(groupMobileActivityRows(timelineRows), sessionStatus) : -1,
    desktopActivePreviewId: summaryDock?.activePreviewId,
    renderedRowKeys: renderedRows.map((row) => row.key),
  });
  const dayLabels = dayBreaks(presentedRows, (row) => row.sortMs, previousCreatedAt);
  const hasNoVisibleContent =
    envelopes.length === 0 && !hasStreamingMessages && !showPendingAssistant && !compacting && !openQuestion;
  const showChatLog = !hasNoVisibleContent || (!activeOverlaysOnly && loading);
  const trailingCardIndex = trailingTurnCardIndex(presentedRows, isMobile);
  const trailingCard = trailingCardIndex < 0 ? null : presentedRows[trailingCardIndex];
  const renderTimelineRow = (entry: TimelineRow, index: number): ReactElement => {
    const prevKind = index === 0 ? null : (presentedRows[index - 1]?.kind ?? null);
    // Spacing groups a turn: an activity row hugs the message above it
    // (≈ the text→icons gap), and a message that follows an activity row
    // gets more air so turns read as separate. A feedback-set card always
    // gets its own air on both sides.
    const gap =
      prevKind === null
        ? ""
        : entry.kind === "activity"
          ? "mt-0"
          : entry.kind === "comment-set" || prevKind === "comment-set"
            ? "mt-4"
            : prevKind === "activity"
              ? "mt-4"
              : "mt-1.5";
    return (
      <div
        key={entry.key}
        className={[
          "min-w-0",
          entry.animate ? "animate-in fade-in duration-200" : "",
          // On phones the reasoning card clears the reply's action row (or the streaming reply) by 16px.
          timelineRowGap(presentedRows, index, isMobile, gap, index === trailingCardIndex && hasStreamingMessages),
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {dayLabels[index] ? (
          // Own spacing on both sides: the row's top gap can be zero (activity rows).
          <ChatDayDivider label={dayLabels[index]} className={index === 0 ? "mb-3" : "my-3"} />
        ) : null}
        {entry.content}
      </div>
    );
  };

  const transcript = (
    <AssistantMarkdownProviders
      firstFileWriteSeqs={firstFileWriteSeqs}
      activeTurnStartSeq={turnStartSeq}
      pendingFileOpen={pendingFileOpen}
      onFolderClick={onFolderClick}
      workspaceTargetKind={workspaceTargetKind}
      installedAppNames={installedAppNames}
    >
      <div
        className={`flex min-w-0 flex-col gap-1.5 px-3 py-6${showChatLog ? "" : " hidden"}`}
        role="log"
        aria-live="off"
        aria-relevant="additions"
      >
        {hasNoVisibleContent ? (
          showChatLog ? (
            <ChatHistorySkeleton />
          ) : null
        ) : (
          <div className="min-w-0">
            {presentedRows.map((entry, index) =>
              index === trailingCardIndex ? null : renderTimelineRow(entry, index),
            )}
            <StreamingAssistantMessages onFileClick={onFileClick} />
            {trailingCard ? renderTimelineRow(trailingCard, trailingCardIndex) : null}
            <TaskVmRecoveryTail envelopes={envelopes} hasPriorRows={renderedRows.length > 0} />
            <ProviderReconnectTail envelopes={envelopes} hasPriorRows={renderedRows.length > 0} />
            {showPendingAssistant ? (
              <div className={renderedRows.length > 0 ? "mt-3" : ""}>
                {liveInstantRead ? (
                  // The live note is the newest instant read the chat's search counts: it names its store item.
                  <div className="contents" {...{ [CONVERSATION_ITEM_ID_DATA_ATTRIBUTE]: liveInstantRead.envelopeId }}>
                    <InstantReadBoot view={liveInstantRead} pendingStartedAtMs={pendingStartedAtMs} />
                  </div>
                ) : (
                  <PendingAssistantRow
                    status={sessionStatus}
                    assistantLabel={assistantAvatarModel(fallbackModel).label}
                    startedAtMs={pendingStartedAtMs}
                    instantRead={null}
                    preparing={preparingProjectComputer}
                  />
                )}
              </div>
            ) : null}
            {compacting ? (
              <div className={renderedRows.length > 0 ? "mt-3" : ""}>
                <RunningStatus startedAtMs={compactingStartedAt ?? Date.now()} label="Compacting context" />
              </div>
            ) : null}
            {showActivePlan && !planInLiveCard ? (
              <div className="mt-3 min-w-0 animate-in fade-in duration-200">
                <TodoListCard
                  todos={plan.todos}
                  elapsedLabel={plan.firstEnvelopeId ? timeline.timeByEnvelopeId.get(plan.firstEnvelopeId) : undefined}
                />
              </div>
            ) : null}
            {openQuestion ? (
              <div className="mt-3 min-w-0 animate-in fade-in duration-200">
                <QuestionCard
                  key={openQuestion.id}
                  sessionId={openQuestion.sessionId}
                  question={openQuestion.question}
                  readOnly={!canEditTask}
                  readOnlyLabel="View only"
                  {...(onAccessLoss ? { onAccessLoss } : {})}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>
      <WorkPreviewAnnouncer
        announcement={latestWorkAnnouncement}
        historyReplayActive={announcementReplayActive || replayAnnouncementBaselinePending}
      />
    </AssistantMarkdownProviders>
  );
  return <ResultCoveredFilesContext.Provider value={coveredFiles}>{transcript}</ResultCoveredFilesContext.Provider>;
}

function StreamingAssistantMessages({
  onFileClick,
}: {
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
}): ReactElement | null {
  const sessionId = useChatSessionStore((state) => state.sessionId);
  const streamingMessages = useChatSessionStore(selectStreamingMessages);
  if (!sessionId || streamingMessages.size === 0) return null;

  return (
    <>
      {Array.from(streamingMessages, ([messageId, text]) => (
        <StreamingAssistantMessage
          key={messageId}
          sessionId={sessionId}
          messageId={messageId}
          text={text}
          onFileClick={onFileClick}
        />
      ))}
    </>
  );
}

function StreamingAssistantMessage({
  sessionId,
  messageId,
  text,
  onFileClick,
}: {
  sessionId: string;
  messageId: string;
  text: string;
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
}): ReactElement {
  const [renderedText, setRenderedText] = useState(text);
  const latestTextRef = useRef(text);
  const frameRef = useRef<number | null>(null);
  latestTextRef.current = text;

  useEffect(() => {
    if (frameRef.current !== null || renderedText === text) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      setRenderedText(latestTextRef.current);
    });
  }, [renderedText, text]);

  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  return (
    <div className="group mt-1.5 flex min-w-0 flex-col items-start gap-1" data-streaming-message-id={messageId}>
      <div className={ASSISTANT_PROSE_CLASS}>
        <AssistantMarkdown
          text={renderedText}
          sessionId={sessionId}
          onFileClick={onFileClick}
          messageSeq={null}
          showWorkspaceImagePreviews
          showcaseExamples
        />
      </div>
    </div>
  );
}

function renderActivityContent({
  envelopes,
  toolResults,
  answersByQuestionId,
  timeline,
  plan,
  onFileClick,
  onFolderClick,
  onImageAnnotated,
  onLocateComment,
  currentUser,
  fallbackModel,
  assistantImagePreviewsById,
  generatedImageWorkspacePaths,
  compactionReceiptsBySeq,
  taskId,
  suppressPlanningTools,
  supersededErrorIds,
  canEditTask,
  sessionStatus,
  onAccessLoss,
  onResetMessage,
  errorRetryContext,
}: {
  envelopes: readonly AgentEventEnvelope[];
  toolResults: Map<string, ToolResultEntry>;
  answersByQuestionId: Map<string, Extract<AgentEventPayload, { type: "agent_answer" }>>;
  timeline: AgentSessionTimeline;
  plan: AgentPlan;
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
  onFolderClick: ((path: string) => void) | undefined;
  onImageAnnotated: ((result: { sourceFile: File; maskFile: File | null }) => void) | undefined;
  onLocateComment: ((commentId: string) => void) | undefined;
  currentUser: ChatMessageUser | null | undefined;
  fallbackModel: AgentModelId;
  assistantImagePreviewsById: Map<string, readonly GeneratedImagePreview[]>;
  generatedImageWorkspacePaths: ReadonlySet<string>;
  compactionReceiptsBySeq: Map<number, ContextCompactionReceiptEstimate>;
  taskId: string | undefined;
  suppressPlanningTools: boolean;
  /** Full-transcript verdicts: a group's own envelope subset cannot see a reply that lands after it. */
  supersededErrorIds: ReadonlySet<string>;
  canEditTask: boolean;
  sessionStatus: AgentSessionStatus | null;
  onAccessLoss: TaskConversationAccessLossHandler | undefined;
  onResetMessage: ((sessionId: string, messageId: string) => Promise<void>) | undefined;
  errorRetryContext: AgentErrorRetryContext | null;
}): ReactNode {
  const renderOne = (envelope: AgentEventEnvelope) => {
    if (
      suppressPlanningTools &&
      envelope.content.type === "tool_use" &&
      isPlanningToolName(envelope.content.toolName)
    ) {
      return null;
    }
    if (envelope.content.type === "error" && supersededErrorIds.has(envelope.id)) return null;
    return isTranscriptRenderableEnvelope(envelope)
      ? renderEnvelope(
          envelope,
          toolResults,
          answersByQuestionId,
          timeline,
          plan,
          onFileClick,
          onFolderClick,
          onImageAnnotated,
          onLocateComment,
          currentUser,
          fallbackModel,
          assistantImagePreviewsById.get(envelope.id),
          generatedImageWorkspacePaths,
          taskId,
          compactionReceiptsBySeq.get(envelope.seq),
          canEditTask,
          sessionStatus,
          onAccessLoss,
          onResetMessage,
          errorRetryContext,
        )
      : null;
  };

  // A child whose final event never landed (worker crash, stop wait ran out) reads as stopped once the turn is over.
  const turnEnded = isSessionFileEditTerminal(sessionStatus);
  const fusionParticipants = buildAgentFusionParticipants(envelopes);
  if (fusionParticipants.length > 0) {
    // The root agent and its Fusion children stream into the SAME activity group.
    // Render the participant timeline AND the root's own remainder (its tool /
    // file / thinking cards, which carry no subagentId) — early-returning only
    // the timeline silently erased all root activity on every Fusion turn.
    // Membership is by envelope identity (the participant arrays hold the same
    // objects), so there is no re-derived subagent-id prefix test here (§14).
    const participantEnvelopes = new Set(fusionParticipants.flatMap((participant) => participant.envelopes));
    const rootRemainder = envelopes.filter((envelope) => !participantEnvelopes.has(envelope));
    return (
      <>
        <AgentFusionActivityTimeline participants={fusionParticipants} renderEnvelope={renderOne} />
        {renderWithSubAgentRuns(rootRemainder, renderOne, turnEnded)}
      </>
    );
  }

  return renderWithSubAgentRuns(envelopes, renderOne, turnEnded);
}

function ChatHistorySkeleton(): ReactElement {
  // Mirrors the chat rhythm (user bubble right, assistant blocks left) so the
  // replay reveal doesn't jump. aria-busy lets assistive tech announce loading.
  return (
    <div className="space-y-3" role="status" aria-busy="true" aria-label="Loading chat history">
      <div className="flex justify-end">
        <Skeleton className="h-10 w-1/2 rounded-md" />
      </div>
      <div className="flex justify-start">
        <Skeleton className="h-24 w-3/4 rounded-md" />
      </div>
      <div className="flex justify-start">
        <Skeleton className="h-8 w-2/5 rounded-md" />
      </div>
    </div>
  );
}

/**
 * One transcript row. Memoized on the same inputs `renderEnvelope` reads: the
 * chat page re-renders for file refreshes, pane focus and composer state, and
 * without this every row of a long session re-rendered with it — markdown
 * re-parsed, actions and avatars redrawn.
 */
const TranscriptEnvelope = memo(function TranscriptEnvelope(props: {
  envelope: AgentEventEnvelope;
  toolResults: Map<string, ToolResultEntry>;
  answersByQuestionId: Map<string, Extract<AgentEventPayload, { type: "agent_answer" }>>;
  timeline: AgentSessionTimeline;
  plan: AgentPlan;
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
  onFolderClick: ((path: string) => void) | undefined;
  onImageAnnotated: ((result: { sourceFile: File; maskFile: File | null }) => void) | undefined;
  onLocateComment: ((commentId: string) => void) | undefined;
  currentUser: ChatMessageUser | null | undefined;
  fallbackModel: AgentModelId;
  generatedImagePreviews: readonly GeneratedImagePreview[] | undefined;
  generatedImageWorkspacePaths: ReadonlySet<string>;
  taskId: string | undefined;
  compactionReceipt: ContextCompactionReceiptEstimate | undefined;
  canEditTask: boolean;
  sessionStatus: AgentSessionStatus | null;
  onAccessLoss: TaskConversationAccessLossHandler | undefined;
  onResetMessage: ((sessionId: string, messageId: string) => Promise<void>) | undefined;
  errorRetryContext: AgentErrorRetryContext | null | undefined;
  originalPrompt: RootRetryPrompt | undefined;
  agentNames: ReadonlyMap<string, string> | undefined;
}): ReactElement | null {
  return renderEnvelope(
    props.envelope,
    props.toolResults,
    props.answersByQuestionId,
    props.timeline,
    props.plan,
    props.onFileClick,
    props.onFolderClick,
    props.onImageAnnotated,
    props.onLocateComment,
    props.currentUser,
    props.fallbackModel,
    props.generatedImagePreviews,
    props.generatedImageWorkspacePaths,
    props.taskId,
    props.compactionReceipt,
    props.canEditTask,
    props.sessionStatus,
    props.onAccessLoss,
    props.onResetMessage,
    props.errorRetryContext,
    props.originalPrompt,
    props.agentNames,
  );
});

function renderEnvelope(
  envelope: AgentEventEnvelope,
  toolResults: Map<string, ToolResultEntry>,
  answersByQuestionId: Map<string, Extract<AgentEventPayload, { type: "agent_answer" }>>,
  timeline: AgentSessionTimeline,
  plan: AgentPlan,
  onFileClick: ((path: string, options?: ChatFileOpenOptions) => void) | undefined,
  onFolderClick: ((path: string) => void) | undefined,
  onImageAnnotated: ((result: { sourceFile: File; maskFile: File | null }) => void) | undefined,
  onLocateComment: ((commentId: string) => void) | undefined,
  currentUser: ChatMessageUser | null | undefined,
  fallbackModel: AgentModelId,
  generatedImagePreviews: readonly GeneratedImagePreview[] | undefined,
  generatedImageWorkspacePaths: ReadonlySet<string>,
  taskId: string | undefined,
  compactionReceipt: ContextCompactionReceiptEstimate | undefined,
  canEditTask: boolean,
  /** The one resolved agent status, threaded down to the Reset affordance. */
  sessionStatus: AgentSessionStatus | null,
  onAccessLoss?: TaskConversationAccessLossHandler,
  onResetMessage?: (sessionId: string, messageId: string) => Promise<void>,
  errorRetryContext?: AgentErrorRetryContext | null,
  originalPrompt?: RootRetryPrompt,
  /** Each `sub_agent` event's shown agent name, by envelope id (`nameTranscriptAgents`). */
  agentNames?: ReadonlyMap<string, string>,
): ReactElement | null {
  const payload: AgentEventPayload = envelope.content;
  const key = envelope.id;
  const timeLabel = timeline.timeByEnvelopeId.get(envelope.id);

  switch (payload.type) {
    case "message": {
      // The labeled note already shows it; this row only anchors the delivered turn.
      if (isProjectChatDeliveryInput(payload)) return null;
      if (payload.role === "user" && payload.continuation) {
        return (
          <div key={key} className="flex min-w-0 flex-col items-center gap-1">
            <StudioContinuationNote cut={payload.continuation} />
          </div>
        );
      }
      const isUser = payload.role === "user";
      // `via` is validated at the SSE boundary (agent-session.ts); only user messages carry it.
      const authorVia = isUser && payload.author && "via" in payload.author ? (payload.author.via ?? null) : null;
      const detachedAuthor = isDetachedAuthor(payload.author);
      const userMessageAuthor = isUser ? userForMessage(payload, currentUser) : null;
      const userMessageLabel = detachedAuthor
        ? authorDisplayName(payload.author)
        : isUser
          ? labelForUserMessage(userMessageAuthor, currentUser)
          : null;
      const checkpointAnchor = isUser ? { [CHAT_CHECKPOINT_DATA_ATTRIBUTE]: envelope.id } : {};
      const readingAnchor = isUser ? {} : { [CHAT_READING_ANCHOR_DATA_ATTRIBUTE]: `message:${envelope.id}` };
      // The live envelope is the store item the history would draw (same id), so the chat's search
      // counts this message from the store and finds it here while the live view owns the turn.
      const conversationItem = { [CONVERSATION_ITEM_ID_DATA_ATTRIBUTE]: envelope.id };
      return (
        <ChatMessageFrame
          key={key}
          {...conversationItem}
          {...checkpointAnchor}
          {...readingAnchor}
          author={isUser ? (isSameUser(userMessageAuthor, currentUser ?? null) ? "self" : "other") : "agent"}
        >
          {isUser ? (
            <ChatMessageIdentity
              side="end"
              avatar={
                detachedAuthor ? null : (
                  <MessageAvatar kind="user" user={userMessageAuthor} currentUser={currentUser ?? null} />
                )
              }
              label={userMessageLabel ?? "You"}
              createdAt={envelope.createdAt}
            />
          ) : (
            <AssistantMessageIdentity model={payload.model ?? fallbackModel} createdAt={envelope.createdAt} />
          )}
          {isUser && payload.route ? <RouteProvenanceNotice route={payload.route} /> : null}
          {!isUser && payload.agentPost ? (
            <AgentPostNotice
              origin={{
                chatId: payload.agentPost.sourceTaskId,
                title: payload.agentPost.sourceTitle,
                requestedByName: payload.agentPost.requestedBy?.name ?? null,
              }}
            />
          ) : null}
          {isUser ? (
            <ChatMessageBubble>
              <UserMessageContent
                text={payload.text}
                skills={payload.skills ?? []}
                apps={payload.apps ?? []}
                attachments={payload.attachments ?? []}
                comments={payload.comments ?? []}
                {...(onLocateComment ? { onCommentClick: onLocateComment } : {})}
                {...(onFileClick ? { onFileClick } : {})}
              />
              {payload.brief ? <YourBriefSummary brief={payload.brief} /> : null}
            </ChatMessageBubble>
          ) : (
            <div className={ASSISTANT_PROSE_CLASS} {...{ [CHAT_SEARCH_BODY_DATA_ATTRIBUTE]: "" }}>
              <AssistantMarkdown
                text={payload.text}
                sessionId={envelope.sessionId}
                onFileClick={onFileClick}
                messageSeq={envelope.seq}
                showWorkspaceImagePreviews
                showcaseExamples
                {...(generatedImagePreviews ? { generatedImagePreviews } : {})}
                generatedImageWorkspacePaths={generatedImageWorkspacePaths}
              />
            </div>
          )}
          {isUser ? <ExternalMessageVia origin={authorVia} /> : null}
          {!isUser && generatedImagePreviews && generatedImagePreviews.length > 0 ? (
            <div className="mt-2 space-y-3">
              {generatedImagePreviews.map((preview) => (
                <GeneratedImagePreviewCard
                  key={preview.id}
                  sessionId={envelope.sessionId}
                  preview={preview}
                  {...(onFolderClick ? { onFolderClick } : {})}
                />
              ))}
            </div>
          ) : null}
          {/*
            The durable transcript's notice for this exact reply. This replay
            hides the durable copy of the message, so without this line the
            notice never reaches the screen the affected designer opens.
          */}
          {isUser ? null : (
            <MessageResultSlot
              messageId={envelope.id}
              stored={payload.result}
              sessionId={envelope.sessionId}
              replyText={payload.text}
              generatedImagePaths={generatedImageWorkspacePaths}
              taskId={taskId}
              canEdit={canEditTask}
              onOpenPath={(path) => onFileClick?.(path, { waitForReady: true })}
            />
          )}
          {isUser ? null : <MessageRecapSlot messageId={envelope.id} stored={payload.recap} />}
          {isUser ? null : <MessageSettlementNotice messageId={envelope.id} />}
          {isUser ? null : <MessageUsedApps messageId={envelope.id} />}
          <MessageCopyButton
            sessionId={envelope.sessionId}
            messageId={envelope.id}
            text={payload.text}
            sessionStatus={sessionStatus}
            align={isUser ? "end" : "start"}
            idleLabel={isUser ? "Copy prompt" : "Copy response"}
            copiedLabel={isUser ? "Prompt copied" : "Response copied"}
            idleTooltip={isUser ? "Copy prompt" : "Copy response"}
            {...(taskId ? { taskId } : {})}
            resetMode={canEditTask ? "active" : "hidden"}
            {...(onResetMessage ? { onReset: onResetMessage } : {})}
          />
          {isUser ? <TrialStartedNote messageId={envelope.id} /> : null}
        </ChatMessageFrame>
      );
    }
    case "thinking": {
      const preview = projectReasoningPreview(payload.text);
      if (preview.text.trim().length === 0) return null;
      return (
        <div key={key} className="flex justify-start">
          <ThinkingBlock
            text={preview.text}
            sessionId={envelope.sessionId}
            onFileClick={onFileClick}
            ContentRenderer={AssistantMarkdown}
          />
        </div>
      );
    }
    case "tool_use": {
      if (payload.toolName === QUESTION_TOOL_NAME) return null;
      if (isPlanningToolName(payload.toolName)) {
        // Only the first planning envelope renders the sticky card; later create/
        // update/read calls fold into it via the accumulated `plan`.
        if (envelope.id !== plan.firstEnvelopeId) return null;
        if (plan.todos.length > 0) {
          return <TodoListCard key={key} todos={plan.todos} elapsedLabel={timeLabel} />;
        }
        // No plan parsed cleanly yet — fall through to the generic ToolUseCard so
        // the raw call is still visible to the user / debugger.
      }
      const result = toolResults.get(envelope.id);
      // Image tools use featured cards; errors/refusals fall through to raw tool details.
      const isImageTool =
        payload.toolName === "mcp__imagegen__generate_image" || payload.toolName === "mcp__imagegen__edit_image";
      if (isImageTool && result && !result.isError) {
        const preview = getGeneratedImagePreview(envelope, result, timeline);
        if (preview) {
          return (
            <GeneratedImagePreviewCard
              key={preview.id}
              sessionId={envelope.sessionId}
              preview={preview}
              {...(onFolderClick ? { onFolderClick } : {})}
            />
          );
        }
      }
      const extra = result ? { result: result.output, isError: result.isError } : {};
      // Like a sub-agent card: once the session is over, a call that never reported back stopped, it is not running.
      const turnEnded = isSessionFileEditTerminal(sessionStatus);
      return (
        <ToolUseCard
          key={key}
          toolName={payload.toolName}
          input={payload.input}
          pending={!result && !turnEnded}
          stoppedWithoutResult={!result && turnEnded}
          elapsedLabel={timeLabel}
          durationLabel={timeline.toolDurationByEnvelopeId.get(envelope.id)}
          defaultOpen={false}
          personalConnection={payload.personalConnection}
          {...extra}
        />
      );
    }
    case "tool_result":
      // Rendered inside the paired tool_use; no standalone output.
      return null;
    case "agent_question": {
      const answer = answersByQuestionId.get(payload.questionId);
      return (
        <QuestionCard
          key={key}
          sessionId={envelope.sessionId}
          question={payload}
          readOnly={!canEditTask}
          readOnlyLabel="View only"
          {...(answer !== undefined && { answer })}
          elapsedLabel={timeLabel}
          {...(onAccessLoss ? { onAccessLoss } : {})}
        />
      );
    }
    case "agent_answer":
      return null;
    case "file_write": {
      if (isTransientWorkspaceFile(payload.path, payload.deletedAt !== null && payload.deletedAt !== undefined)) {
        return null;
      }
      const clickHandler = onFileClick ? { onClick: () => onFileClick(payload.path, { waitForReady: true }) } : {};
      return (
        <CoveredFileGate key={key} id={envelope.id}>
          <FileWriteCard
            sessionId={envelope.sessionId}
            path={payload.path}
            size={payload.size}
            mimeType={payload.mimeType}
            deleted={payload.deletedAt !== null && payload.deletedAt !== undefined}
            elapsedLabel={timeLabel}
            {...(onImageAnnotated ? { onImageAnnotated } : {})}
            {...clickHandler}
          />
        </CoveredFileGate>
      );
    }
    case "sub_agent": {
      const status = subAgentStatusText(payload);
      return (
        <p key={key} className="rounded-md bg-surface px-3 py-2 text-studio-chat-ui text-muted-foreground">
          <span className="font-medium text-foreground">
            {agentNames?.get(envelope.id) ?? displayAgentName({ name: payload.agentName })}
          </span>{" "}
          {status.verb}
          {status.cause ? <span className="text-foreground">: {displayPaths(status.cause)}</span> : null}
          {payload.model ? (
            <span className="ml-2 text-text-muted">Model: {agentFusionModelLabel(payload.model)}</span>
          ) : null}
          {timeLabel ? <span className="ml-2 text-text-muted">{timeLabel}</span> : null}
        </p>
      );
    }
    case "lifecycle": {
      if (drawsProviderAuthFailureCard(payload)) {
        return (
          <ProviderAuthFailureCard
            key={key}
            envelope={envelope}
            taskId={taskId}
            originalPrompt={originalPrompt}
            retryContext={errorRetryContext}
          />
        );
      }
      if (payload.trialStop) {
        return (
          <div key={key} className="flex min-w-0 flex-col items-center gap-1">
            <TrialStopNote refillsAt={payload.trialStop.refillsAt} endsAt={payload.trialStop.endsAt} />
          </div>
        );
      }
      return null;
    }
    case "boot_note":
      return null;
    case "error":
      return <ProviderErrorMessage key={key} payload={payload} createdAt={envelope.createdAt} />;
    case "compact_boundary":
      return compactionReceipt ? <ContextCompactionReceipt key={key} receipt={compactionReceipt} /> : null;
    case "model_fallback":
      return (
        <ModelFallbackCard
          key={key}
          originalModel={payload.originalModel}
          fallbackModel={payload.fallbackModel}
          category={payload.category ?? null}
          explanation={payload.explanation ?? null}
        />
      );
    case "tool_summary":
      return (
        <p key={key} className="rounded-md bg-surface px-3 py-2 text-studio-chat-ui text-muted-foreground">
          {displayPaths(payload.summary)}
          {timeLabel ? <span className="ml-2 text-text-muted">{timeLabel}</span> : null}
        </p>
      );
    default: {
      const _never: never = payload;
      void _never;
      return null;
    }
  }
}
export function ModelFallbackCard({
  originalModel,
  fallbackModel,
  category,
  explanation,
}: {
  originalModel: string;
  fallbackModel: string;
  category: string | null;
  explanation: string | null;
}): ReactElement {
  return (
    <div className="rounded-md border border-info/25 bg-info/5 px-3 py-2 text-studio-chat-ui text-foreground">
      <div className="flex items-start gap-2">
        <ArrowLeftRight className="mt-0.5 size-4 shrink-0 text-info" />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-foreground">
            Switched model{category ? ` after a ${category} refusal` : " after a refusal"}
          </div>
          <div className="mt-0.5 break-words text-muted-foreground">
            <span className="font-medium text-foreground">{originalModel}</span>
            {" → "}
            <span className="font-medium text-foreground">{fallbackModel}</span>
          </div>
          {explanation ? <div className="mt-1 break-words text-text-muted">{explanation}</div> : null}
        </div>
      </div>
    </div>
  );
}
