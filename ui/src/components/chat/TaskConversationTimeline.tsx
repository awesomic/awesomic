import {
  memo,
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  AgentModelId,
  AgentSessionStatus,
  RuntimeBackendKind,
  TodoItem,
} from "../../api/agent-session";
import type { TaskConversationItem, TaskConversationToolGroup } from "../../api/task-conversation";
import type { ChatFileOpenOptions, PendingFileOpenState } from "../../hooks/use-trusted-preview-selection";
import {
  buildAssistantImagePreviewMap,
  buildImageToolResultMap,
  type GeneratedImagePreview,
  getImagegenToolResultWorkspacePaths,
} from "../../lib/agent-image-previews";
import { buildAgentSessionTimeline } from "../../lib/agent-session-timeline";
import { groupAgentTranscript } from "../../lib/agent-transcript-groups";
import { dayBreaks } from "../../lib/chat-day-label";
import { activeTurnStartSeq } from "../../lib/chat-file-link-readiness";
import {
  CHAT_CHECKPOINT_DATA_ATTRIBUTE,
  CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE,
  checkpointIdPerRow,
} from "../../lib/chat-message-checkpoints";
import { CHAT_SEARCH_BODY_DATA_ATTRIBUTE, CONVERSATION_ITEM_ID_DATA_ATTRIBUTE } from "../../lib/chat-search";
import { CHAT_READING_ANCHOR_DATA_ATTRIBUTE } from "../../lib/chat-tail-follow";
import {
  foldRuntimeNotesIntoToolGroups,
  mergeAdjacentToolGroups,
  toolGroupEndTimes,
} from "../../lib/merge-tool-groups";
import { authorDisplayName, isDetachedAuthor } from "../../lib/message-author";
import { questionPayload } from "../../lib/open-question";
import { providerAuthFailureEnvelopeFromHistory } from "../../lib/provider-auth-failure";
import { runtimeModelLabel } from "../../lib/runtime-model-label";
import { isSessionFileEditTerminal } from "../../lib/session-file-edit";
import { supersededConversationErrorIds } from "../../lib/superseded-agent-errors";
import type { TaskConversationAccessLossHandler } from "../../lib/task-conversation-access-loss";
import { selectEnvelopes, useChatSessionStore } from "../../stores/chat-session-store";
import { useMessageResultStore } from "../../stores/message-result-store";
import type { TaskConversationTaskState } from "../../stores/task-conversation-store";
import { YourBriefSummary } from "../brief-planner/YourBriefSummary";
import { ExternalMessageVia } from "../connect/ExternalOriginBadge";
import { ImageGalleryRow, useGalleryRows } from "../shared/image-gallery";
import { Button, Skeleton } from "../ui";
import { AssistantMarkdown, type AssistantMarkdownFileReadiness, type WorkspaceTargetKind } from "./AgentChatView";
import { AgentPostNotice } from "./AgentPostNotice";
import { ChatDayDivider } from "./chat-day-divider";
import { type ChatMessageUser, MessageAvatar } from "./chat-message-avatar";
import { ASSISTANT_PROSE_CLASS, ChatMessageBubble, ChatMessageIdentity } from "./chat-message-parts";
import { ChatTailAnnouncer } from "./chat-tail-announcer";
import { FileWriteCard } from "./FileWriteCard";
import { GeneratedImagePreviewCard } from "./GeneratedImagePreviewCard";
import { InstantReadMessage } from "./InstantReadBoot";
import { MessageCopyButton } from "./MessageActions";
import { MessageRecapSlot } from "./MessageRecap";
import { ChatMessageFrame } from "./message/ChatMessage";
import { ProviderAuthFailureCard } from "./ProviderAuthTranscriptCards";
import { ProviderErrorMessage } from "./ProviderErrorMessage";
import { QuestionCard } from "./QuestionCard";
import { RouteProvenanceNotice } from "./RouteProvenanceNotice";
import { RuntimeProvenanceLine } from "./RuntimeProvenanceLine";
import { coveredFileRowIds, drawnResultCards } from "./result-card/covered-files";
import { MessageResultSlot } from "./result-card/MessageResultSlot";
import { useResultCardSlots } from "./result-card/use-result-card-slots";
import { SettlementNotice } from "./SettlementNotice";
import { StudioContinuationNote } from "./StudioContinuationNote";
import { TodoListCard } from "./TodoListCard";
import { ToolGroupRow } from "./ToolGroupRow";
import { TrialStopNote } from "./TrialStopNote";
import { TrialStartedNote } from "./trial-started-notice-context";
import { MessageUsedApps } from "./UsedAppIcons";
import { UserMessageContent } from "./UserMessageContent";
import { type ConversationRowScroller, useConversationVirtualizer } from "./use-conversation-virtualizer";

interface TaskConversationTimelineProps {
  state: TaskConversationTaskState | null;
  currentUser?: ChatMessageUser | null;
  fallbackModel: AgentModelId;
  activeSessionStatus: AgentSessionStatus | null;
  canEditTask: boolean;
  taskId: string;
  onFileClick?: (path: string, options?: ChatFileOpenOptions) => void;
  pendingFileOpen?: PendingFileOpenState;
  onFolderClick?: (path: string) => void;
  workspaceTargetKind?: (path: string) => WorkspaceTargetKind;
  onImageAnnotated?: (result: { sourceFile: File; maskFile: File | null }) => void;
  onLoadEarlier: () => Promise<void>;
  onRetry: () => void;
  /** The current provider session is already rendered by AgentChatView below this timeline. */
  hasVisibleSessionReplay?: boolean;
  onResetMessage: (sourceSessionId: string, messageId: string) => Promise<void>;
  onAccessLoss?: TaskConversationAccessLossHandler;
  /** The chat's scroller: the history start auto-loads as it nears this element's view, and rows mount around it. */
  scrollerRef: RefObject<HTMLElement | null>;
  /** Whether the reader follows the tail: only then is a reply settling there announced. */
  followsTail: boolean;
  /** Filled with a handle that scrolls to a history row, mounted or not (checkpoint jumps). */
  rowScrollerRef?: RefObject<ConversationRowScroller | null>;
}

interface PlanDisplay {
  envelopeId: string;
  todos: readonly TodoItem[];
}

type UserMessagePayload = Extract<AgentEventPayload, { type: "message" }>;

interface ActiveUserPresentation {
  skills: NonNullable<UserMessagePayload["skills"]>;
  apps: NonNullable<UserMessagePayload["apps"]>;
  attachments: NonNullable<UserMessagePayload["attachments"]>;
  comments: NonNullable<UserMessagePayload["comments"]>;
  brief: UserMessagePayload["brief"];
}

type TaskSessionFileReadiness = Pick<AssistantMarkdownFileReadiness, "files" | "firstFileWriteSeqs">;

const EMPTY_FILE_READINESS: TaskSessionFileReadiness["files"] = new Map();
const EMPTY_FIRST_WRITE_SEQS: TaskSessionFileReadiness["firstFileWriteSeqs"] = new Map();
const EMPTY_GENERATED_IMAGE_PREVIEWS: readonly GeneratedImagePreview[] = [];
const EMPTY_GENERATED_IMAGE_PATHS: ReadonlySet<string> = new Set();
const NO_OPEN_TOOL_GROUPS: ReadonlySet<string> = new Set();
const UNKNOWN_DURABLE_USER: ChatMessageUser = {
  id: "",
  email: "",
  name: "User",
  avatarUrl: null,
};

function buildActiveUserPresentations(
  envelopes: readonly AgentEventEnvelope[],
): ReadonlyMap<string, ActiveUserPresentation> {
  const presentations = new Map<string, ActiveUserPresentation>();
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type !== "message" || payload.role !== "user") continue;
    presentations.set(envelope.id, {
      skills: payload.skills ?? [],
      apps: payload.apps ?? [],
      attachments: payload.attachments ?? [],
      comments: payload.comments ?? [],
      brief: payload.brief,
    });
  }
  return presentations;
}

/**
 * Every live merge hands over a new `items` array, so each session keeps its
 * previous readiness object while its file entries are unchanged: a new one
 * would re-render, and re-parse, every memoized row of that session.
 */
function buildTaskFileReadiness(
  items: readonly TaskConversationItem[],
  previous: ReadonlyMap<string, TaskSessionFileReadiness>,
): ReadonlyMap<string, TaskSessionFileReadiness> {
  const bySession = buildFreshTaskFileReadiness(items);
  for (const [sessionId, readiness] of bySession) {
    const prior = previous.get(sessionId);
    if (
      prior &&
      sameEntries(prior.files, readiness.files, (a, b) => a.seq === b.seq && a.deletedAt === b.deletedAt) &&
      sameEntries(prior.firstFileWriteSeqs, readiness.firstFileWriteSeqs, (a, b) => a === b)
    ) {
      bySession.set(sessionId, prior);
    }
  }
  return bySession;
}

function sameEntries<V>(a: ReadonlyMap<string, V>, b: ReadonlyMap<string, V>, same: (a: V, b: V) => boolean): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (other === undefined || !same(value, other)) return false;
  }
  return true;
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function buildFreshTaskFileReadiness(items: readonly TaskConversationItem[]): Map<string, TaskSessionFileReadiness> {
  const mutableBySession = new Map<
    string,
    {
      files: Map<string, { seq: number; deletedAt: string | null }>;
      firstFileWriteSeqs: Map<string, number>;
    }
  >();
  for (const item of items) {
    if (item.type !== "file") continue;
    let readiness = mutableBySession.get(item.sourceSessionId);
    if (!readiness) {
      readiness = { files: new Map(), firstFileWriteSeqs: new Map() };
      mutableBySession.set(item.sourceSessionId, readiness);
    }
    readiness.files.set(item.path, { seq: item.seq, deletedAt: item.deletedAt });
    if (item.deletedAt !== null) {
      readiness.firstFileWriteSeqs.delete(item.path);
    } else if (!readiness.firstFileWriteSeqs.has(item.path)) {
      readiness.firstFileWriteSeqs.set(item.path, item.seq);
    }
  }
  return mutableBySession;
}

export function TaskConversationTimeline({
  state,
  currentUser,
  fallbackModel,
  activeSessionStatus,
  canEditTask,
  taskId,
  onFileClick,
  pendingFileOpen = null,
  onFolderClick,
  workspaceTargetKind,
  onImageAnnotated,
  onLoadEarlier,
  onRetry,
  hasVisibleSessionReplay = false,
  onResetMessage,
  onAccessLoss,
  scrollerRef,
  followsTail,
  rowScrollerRef,
}: TaskConversationTimelineProps): ReactElement {
  const items = state?.items ?? [];
  const activeEnvelopes = useChatSessionStore(selectEnvelopes);
  const supersededErrorIds = useMemo(() => supersededConversationErrorIds(items), [items]);
  const activeUserPresentations = useMemo(() => buildActiveUserPresentations(activeEnvelopes), [activeEnvelopes]);
  const activeToolResults = useMemo(() => buildImageToolResultMap(activeEnvelopes), [activeEnvelopes]);
  const activeImagePreviewsByAssistantId = useMemo(
    () =>
      buildAssistantImagePreviewMap(
        groupAgentTranscript(activeEnvelopes),
        activeToolResults,
        buildAgentSessionTimeline(activeEnvelopes),
      ),
    [activeEnvelopes, activeToolResults],
  );
  // Both reach every memoized row of a session, so each keeps its identity while
  // its content is unchanged: a streamed batch must not re-parse settled replies.
  const previousGeneratedImagePaths = useRef(EMPTY_GENERATED_IMAGE_PATHS);
  const activeGeneratedImagePaths = useMemo(() => {
    const next = getImagegenToolResultWorkspacePaths(activeEnvelopes, activeToolResults);
    if (sameMembers(next, previousGeneratedImagePaths.current)) return previousGeneratedImagePaths.current;
    previousGeneratedImagePaths.current = next;
    return next;
  }, [activeEnvelopes, activeToolResults]);
  const previousFileReadiness = useRef<ReadonlyMap<string, TaskSessionFileReadiness>>(new Map());
  const fileReadinessBySession = useMemo(() => {
    previousFileReadiness.current = buildTaskFileReadiness(items, previousFileReadiness.current);
    return previousFileReadiness.current;
  }, [items]);
  const turnStartSeq = useMemo(
    () => activeTurnStartSeq(activeEnvelopes, isSessionFileEditTerminal(activeSessionStatus)),
    [activeEnvelopes, activeSessionStatus],
  );
  const answers = useMemo(() => {
    const byQuestionId = new Map<string, Extract<TaskConversationItem, { type: "answer" }>>();
    for (const item of items) if (item.type === "answer") byQuestionId.set(item.questionId, item);
    return byQuestionId;
  }, [items]);
  const plans = useMemo(() => buildPlanDisplays(items), [items]);
  // A drawn result card replaces the file rows of the files it shows.
  const liveResults = useMessageResultStore((state) => state.byMessageId);
  const resultCards = useMemo(
    () => drawnResultCards(items, liveResults, activeGeneratedImagePaths),
    [items, liveResults, activeGeneratedImagePaths],
  );
  const coveredFiles = useMemo(() => coveredFileRowIds(items, resultCards), [items, resultCards]);
  useResultCardSlots(taskId, resultCards, "history");
  // One turn's tool groups read as one row of work; its runtime note moves into that row.
  const { rows, runtimeByGroupId, toolGroupEnds, toolGroupParts } = useMemo(() => {
    const drawn = mergeAdjacentToolGroups(
      items.filter((item) => drawsConversationRow(item, supersededErrorIds, plans, coveredFiles)),
    );
    const folded = foldRuntimeNotesIntoToolGroups(drawn.items);
    return {
      rows: folded.items,
      toolGroupParts: drawn.partsById,
      runtimeByGroupId: folded.runtimeByGroupId,
      toolGroupEnds: toolGroupEndTimes(folded.items),
    };
  }, [items, supersededErrorIds, plans, coveredFiles]);
  const rowAliasIds = useMemo(
    () => new Map(Array.from(toolGroupParts, ([id, parts]) => [id, parts.map((part) => part.id)])),
    [toolGroupParts],
  );
  const liveToolGroupId = useMemo(
    () => runningTailToolGroupId(rows, state?.activeSessionId ?? null, activeSessionStatus),
    [rows, state?.activeSessionId, activeSessionStatus],
  );
  const dayLabels = useMemo(() => dayBreaks(rows, (item) => item.createdAt), [rows]);
  const rowCheckpointIds = useMemo(
    () => checkpointIdPerRow(rows.map((item) => (item.type === "message" && item.role === "user" ? item.id : null))),
    [rows],
  );
  const rowIds = useMemo(() => rows.map((item) => item.id), [rows]);
  const galleryRow = useGalleryRows(rowIds);
  const listRef = useRef<HTMLDivElement>(null);
  const { virtualizer, onRowFocus, onRowBlur } = useConversationVirtualizer({
    taskId,
    rows,
    dayLabels,
    scrollerRef,
    listRef,
    rowScrollerRef,
    rowAliasIds,
    followsTail,
  });
  // A Needs-you link (`?question=`) names a row the window may not have mounted:
  // bring it in once, so the panel's `useChatTarget` finds and centers it.
  const deepLinkedRef = useRef("");
  useEffect(() => {
    const questionId = new URLSearchParams(globalThis.location?.search ?? "").get("question");
    if (!questionId) return;
    const key = `${taskId}:${questionId}`;
    if (deepLinkedRef.current === key) return;
    const index = rows.findIndex((row) => row.type === "question" && row.questionId === questionId);
    if (index < 0) return;
    deepLinkedRef.current = key;
    const mounted = Array.from(document.querySelectorAll("[data-question-id]")).some(
      (node) => node.getAttribute("data-question-id") === questionId,
    );
    if (!mounted) virtualizer.scrollToIndex(index, { align: "center" });
  }, [rows, taskId, virtualizer]);
  // A row scrolled out of the window unmounts; an opened tool group opens again when it comes back.
  const [openToolGroupIds, setOpenToolGroupIds] = useState(NO_OPEN_TOOL_GROUPS);
  // A merged row records every stored group it sums, so it stays open when an older page changes which group leads it.
  const handleToolGroupOpenChange = useCallback((ids: readonly string[], open: boolean) => {
    setOpenToolGroupIds((current) => {
      if (ids.every((id) => current.has(id) === open)) return current;
      const next = new Set(current);
      for (const id of ids) {
        if (open) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);
  const loading = state === null || state.loadState === "idle" || state.loadState === "initial_loading";

  if (state?.accessDenied) {
    return (
      <HistoryError
        message="This conversation is unavailable or you no longer have access."
        onRetry={onRetry}
        testId="task-conversation-access-error"
      />
    );
  }

  if (loading && items.length === 0) return <TaskConversationSkeleton />;

  if (state?.loadState === "transient_error" && items.length === 0 && !hasVisibleSessionReplay) {
    return (
      <HistoryError
        message="Conversation history couldn't be loaded. Check your connection and retry."
        onRetry={onRetry}
        testId="task-conversation-load-error"
      />
    );
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-1.5 px-3 pt-4 phone:pt-2"
      role="log"
      // Rows mount as the reader scrolls and earlier pages arrive above: none
      // of that is news. A reply settling at the tail is announced on its own.
      aria-live="off"
      data-testid="task-conversation-timeline"
    >
      <ChatTailAnnouncer rows={rows} followsTail={followsTail} />
      <HistoryStart state={state} onLoadEarlier={onLoadEarlier} scrollerRef={scrollerRef} />
      {rows.length === 0 ? null : (
        // biome-ignore lint/a11y/noStaticElementInteractions: focus only bubbles here to keep the focused row mounted; it is not an interaction.
        <div
          ref={listRef}
          className="relative min-w-0"
          // The list keeps the reader's row in place itself; browser anchoring would correct it twice.
          style={{ height: virtualizer.getTotalSize(), overflowAnchor: "none" }}
          onFocus={onRowFocus}
          onBlur={onRowBlur}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const item = rows[virtualRow.index];
            if (!item) return null;
            const dayLabel = dayLabels[virtualRow.index];
            return (
              <div
                key={virtualRow.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                {...{ [CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE]: rowCheckpointIds[virtualRow.index] ?? "" }}
                className="absolute inset-x-0 min-w-0 space-y-4"
                style={{ top: virtualRow.start - virtualizer.options.scrollMargin }}
              >
                {dayLabel ? <ChatDayDivider label={dayLabel} className="phone:mb-2" /> : null}
                <ImageGalleryRow value={galleryRow(item.id)}>
                  <TaskConversationRow
                    item={item}
                    answer={item.type === "question" ? answers.get(item.questionId) : undefined}
                    plan={plans.get(item.id)}
                    activeSessionId={state?.activeSessionId ?? null}
                    currentUser={currentUser ?? null}
                    fallbackModel={fallbackModel}
                    activeSessionStatus={activeSessionStatus}
                    turnStartSeq={turnStartSeq}
                    toolGroupSettled={item.id !== liveToolGroupId}
                    toolGroupOpen={(toolGroupParts.get(item.id) ?? [item]).some((part) =>
                      openToolGroupIds.has(part.id),
                    )}
                    toolGroupParts={toolGroupParts.get(item.id)}
                    toolGroupEndedAt={toolGroupEnds.get(item.id)}
                    toolGroupRuntime={runtimeByGroupId.get(item.id)}
                    onToolGroupOpenChange={handleToolGroupOpenChange}
                    canEditTask={canEditTask}
                    activeUserPresentation={
                      item.type === "message" && item.sourceSessionId === state?.activeSessionId
                        ? activeUserPresentations.get(item.id)
                        : undefined
                    }
                    generatedImagePreviews={
                      item.type === "message" &&
                      item.role === "assistant" &&
                      item.sourceSessionId === state?.activeSessionId
                        ? activeImagePreviewsByAssistantId.get(item.id)
                        : undefined
                    }
                    generatedImageWorkspacePaths={
                      "sourceSessionId" in item && item.sourceSessionId === state?.activeSessionId
                        ? activeGeneratedImagePaths
                        : EMPTY_GENERATED_IMAGE_PATHS
                    }
                    fileReadiness={fileReadinessBySession.get("sourceSessionId" in item ? item.sourceSessionId : "")}
                    pendingFileOpen={pendingFileOpen}
                    onFolderClick={onFolderClick}
                    workspaceTargetKind={workspaceTargetKind}
                    taskId={taskId}
                    {...(onFileClick ? { onFileClick } : {})}
                    {...(onImageAnnotated ? { onImageAnnotated } : {})}
                    onResetMessage={onResetMessage}
                    {...(onAccessLoss ? { onAccessLoss } : {})}
                  />
                </ImageGalleryRow>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function HistoryStart({
  state,
  onLoadEarlier,
  scrollerRef,
}: {
  state: TaskConversationTaskState | null;
  onLoadEarlier: () => Promise<void>;
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactElement | null {
  const loadButtonRef = useRef<HTMLButtonElement>(null);
  const startMarkerRef = useRef<HTMLParagraphElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(false);
  const canAutoLoad = Boolean(
    state && state.items.length > 0 && state.hasMore && !state.pageLoading && !state.pageError,
  );
  const loadEarlier = useEffectEvent(() => void onLoadEarlier());

  useEffect(() => {
    if (state?.pageLoading || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    (loadButtonRef.current ?? startMarkerRef.current)?.focus({ preventScroll: true });
  }, [state?.pageLoading]);

  // Scrolling up loads the next older page about a screen before the reader
  // reaches it, through the same anchored path as the button, so the rows on
  // screen stay put. A failed page waits for the button's retry. Each settled
  // page re-arms the observer, which re-checks whether the start is still near.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!canAutoLoad || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        loadEarlier();
      },
      { root: scrollerRef.current, rootMargin: "100% 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canAutoLoad, scrollerRef]);

  if (!state || state.items.length === 0) return null;
  if (state.hasMore) {
    return (
      <div ref={sentinelRef} className="mb-3 flex flex-col items-center gap-2">
        <Button
          ref={loadButtonRef}
          type="button"
          variant="outline"
          size="sm"
          disabled={state.pageLoading}
          data-testid="load-earlier-messages"
          onClick={() => {
            restoreFocusRef.current = true;
            void onLoadEarlier();
          }}
        >
          {state.pageLoading
            ? "Loading earlier messages…"
            : state.pageError
              ? "Retry earlier messages"
              : "Load earlier messages"}
        </Button>
      </div>
    );
  }
  // On a phone the day pill right under it already says where the chat begins,
  // so the marker stays only as the focus target for screen readers.
  return (
    <p
      ref={startMarkerRef}
      className="mb-3 text-center text-xs text-text-muted phone:sr-only"
      data-testid="conversation-start"
      tabIndex={-1}
    >
      Start of conversation
    </p>
  );
}

/**
 * One row of the durable history. Memoized: the chat page re-renders for its
 * route, panes and composer, and without this every row of a long chat
 * re-rendered with it. Its props are stable store items, memoized maps and the
 * page's stable callbacks.
 */
const TaskConversationRow = memo(function TaskConversationRow({
  item,
  answer,
  plan,
  activeSessionId,
  currentUser,
  fallbackModel,
  activeSessionStatus,
  turnStartSeq,
  toolGroupSettled,
  toolGroupOpen,
  toolGroupParts,
  toolGroupEndedAt,
  toolGroupRuntime,
  onToolGroupOpenChange,
  canEditTask,
  activeUserPresentation,
  generatedImagePreviews,
  generatedImageWorkspacePaths,
  fileReadiness,
  pendingFileOpen,
  onFolderClick,
  workspaceTargetKind,
  taskId,
  onFileClick,
  onImageAnnotated,
  onResetMessage,
  onAccessLoss,
}: {
  item: TaskConversationItem;
  answer: Extract<TaskConversationItem, { type: "answer" }> | undefined;
  plan: PlanDisplay | undefined;
  activeSessionId: string | null;
  currentUser: ChatMessageUser | null;
  fallbackModel: AgentModelId;
  activeSessionStatus: AgentSessionStatus | null;
  turnStartSeq: number | null;
  /** Not the tail tool group of a running turn: a call without a result there never spins. */
  toolGroupSettled: boolean;
  toolGroupOpen: boolean;
  /** The stored groups a merged tool-group row sums. */
  toolGroupParts: readonly TaskConversationToolGroup[] | undefined;
  toolGroupEndedAt: string | undefined;
  toolGroupRuntime: RuntimeBackendKind | undefined;
  onToolGroupOpenChange: (ids: readonly string[], open: boolean) => void;
  canEditTask: boolean;
  activeUserPresentation: ActiveUserPresentation | undefined;
  generatedImagePreviews: readonly GeneratedImagePreview[] | undefined;
  generatedImageWorkspacePaths: ReadonlySet<string>;
  fileReadiness: TaskSessionFileReadiness | undefined;
  pendingFileOpen: PendingFileOpenState;
  onFolderClick: ((path: string) => void) | undefined;
  workspaceTargetKind: ((path: string) => WorkspaceTargetKind) | undefined;
  taskId: string;
  onFileClick?: (path: string, options?: ChatFileOpenOptions) => void;
  onImageAnnotated?: (result: { sourceFile: File; maskFile: File | null }) => void;
  onResetMessage: (sourceSessionId: string, messageId: string) => Promise<void>;
  onAccessLoss?: TaskConversationAccessLossHandler;
}): ReactElement | null {
  const sourceSessionId = "sourceSessionId" in item ? item.sourceSessionId : null;
  // Stable per row, so a row re-render that changes nothing about its links does not re-parse its markdown.
  const markdownFileClick = useMemo(
    () =>
      onFileClick && sourceSessionId !== null
        ? (path: string, options?: ChatFileOpenOptions) => onFileClick(path, { ...options, sourceSessionId })
        : undefined,
    [onFileClick, sourceSessionId],
  );
  const rowProps = {
    [CONVERSATION_ITEM_ID_DATA_ATTRIBUTE]: item.id,
    "data-conversation-epoch": String(item.epochIndex),
  };
  switch (item.type) {
    case "instant_read":
      return (
        <div {...rowProps} className="flex min-w-0 flex-col items-start gap-1">
          <InstantReadMessage text={item.text} createdAt={item.createdAt} />
        </div>
      );
    case "message": {
      if (item.role === "user" && item.continuation) {
        return (
          <div {...rowProps} className="flex min-w-0 flex-col items-center gap-1">
            <StudioContinuationNote cut={item.continuation} />
          </div>
        );
      }
      const isUser = item.role === "user";
      // A live row's envelope wins; a reopened chat's older rows carry their own chips.
      const userPresentation = activeUserPresentation ?? item;
      const durableUser = isUser ? durableUserForMessage(item) : null;
      const detached = isDetachedAuthor(item.author);
      const isCurrentUser = Boolean(
        isUser && item.author && "id" in item.author && currentUser && item.author.id === currentUser.id,
      );
      const userLabel = isCurrentUser ? "You" : authorDisplayName(item.author) || "User";
      const model = item.model ?? fallbackModel;
      // The model that RAN, not the picker entry it happens to resemble.
      // Routing this through the picker normalizer rendered a
      // `cursor/composer-2.5` turn as "GPT-5.6 Terra": Composer is absent from
      // the picker, so the normalizer fell through to the default pick.
      const modelLabel = runtimeModelLabel(model);
      const resetMode = !canEditTask ? "hidden" : item.sourceSessionId === activeSessionId ? "active" : "archived";
      return (
        <ChatMessageFrame
          {...rowProps}
          {...(isUser ? { [CHAT_CHECKPOINT_DATA_ATTRIBUTE]: item.id } : {})}
          {...(isUser ? {} : { [CHAT_READING_ANCHOR_DATA_ATTRIBUTE]: `message:${item.id}` })}
          author={isUser ? (isCurrentUser ? "self" : "other") : "agent"}
        >
          <ChatMessageIdentity
            side={isUser ? "end" : "start"}
            avatar={
              isUser && !detached ? (
                <MessageAvatar kind="user" user={durableUser} currentUser={currentUser} />
              ) : isUser ? null : (
                <MessageAvatar kind="assistant" model={model} />
              )
            }
            label={isUser ? userLabel : modelLabel}
            createdAt={item.createdAt}
          />
          {isUser && item.route ? <RouteProvenanceNotice route={item.route} /> : null}
          {!isUser && item.agentPost ? (
            <AgentPostNotice
              origin={{
                chatId: item.agentPost.sourceChatId,
                title: item.agentPost.sourceTitle,
                requestedByName: item.agentPost.requestedByName,
              }}
            />
          ) : null}
          {isUser ? (
            <ChatMessageBubble>
              {/* Execution receipts remain transcript metadata; the chat bubble shows only user-authored content. */}
              <UserMessageContent
                text={item.text}
                skills={userPresentation.skills ?? []}
                apps={userPresentation.apps ?? []}
                attachments={userPresentation.attachments ?? []}
                comments={userPresentation.comments ?? []}
                {...(onFileClick
                  ? {
                      onFileClick: (path: string) => onFileClick(path, { sourceSessionId: item.sourceSessionId }),
                    }
                  : {})}
              />
              {userPresentation.brief ? <YourBriefSummary brief={userPresentation.brief} /> : null}
            </ChatMessageBubble>
          ) : (
            <div className={ASSISTANT_PROSE_CLASS} {...{ [CHAT_SEARCH_BODY_DATA_ATTRIBUTE]: "" }}>
              <AssistantMarkdown
                text={item.text}
                sessionId={item.sourceSessionId}
                onFileClick={markdownFileClick}
                messageSeq={item.seq}
                showWorkspaceImagePreviews
                showcaseExamples
                generatedImagePreviews={generatedImagePreviews ?? EMPTY_GENERATED_IMAGE_PREVIEWS}
                generatedImageWorkspacePaths={generatedImageWorkspacePaths}
                {...(onFolderClick ? { onFolderClick } : {})}
                {...(workspaceTargetKind ? { workspaceTargetKind } : {})}
                fileReadiness={{
                  files: fileReadiness?.files ?? EMPTY_FILE_READINESS,
                  firstFileWriteSeqs: fileReadiness?.firstFileWriteSeqs ?? EMPTY_FIRST_WRITE_SEQS,
                  activeTurnStartSeq: item.sourceSessionId === activeSessionId ? turnStartSeq : null,
                  pendingFileOpen: item.sourceSessionId === activeSessionId ? pendingFileOpen : null,
                }}
              />
            </div>
          )}
          {isUser ? <ExternalMessageVia origin={item.authorVia} /> : null}
          {!isUser && generatedImagePreviews && generatedImagePreviews.length > 0 ? (
            <div className="mt-2 space-y-3">
              {generatedImagePreviews.map((preview) => (
                <GeneratedImagePreviewCard
                  key={preview.id}
                  sessionId={item.sourceSessionId}
                  preview={preview}
                  {...(onFolderClick ? { onFolderClick } : {})}
                />
              ))}
            </div>
          ) : null}
          {/*
            Bound to this reply by the id settlement recorded at mark time, so
            it can never drift onto a neighbouring turn with the same text.
          */}
          {isUser ? null : (
            <MessageResultSlot
              messageId={item.id}
              stored={item.result}
              sessionId={item.sourceSessionId}
              replyText={item.text}
              generatedImagePaths={generatedImageWorkspacePaths}
              taskId={taskId}
              canEdit={canEditTask}
              onOpenPath={(path) =>
                onFileClick?.(path, {
                  sourceSessionId: item.sourceSessionId,
                  waitForReady: item.sourceSessionId === activeSessionId,
                })
              }
            />
          )}
          {isUser ? null : <MessageRecapSlot messageId={item.id} stored={item.recap} />}
          {isUser ? null : <MessageUsedApps messageId={item.id} />}
          {item.settlement && item.settlement.state !== "settled" ? (
            <div className="mt-1.5">
              <SettlementNotice notice={item.settlement} />
            </div>
          ) : null}
          <MessageCopyButton
            sessionId={item.sourceSessionId}
            messageId={item.id}
            text={item.text}
            sessionStatus={activeSessionStatus}
            align={isUser ? "end" : "start"}
            idleLabel={isUser ? "Copy prompt" : "Copy response"}
            copiedLabel={isUser ? "Prompt copied" : "Response copied"}
            idleTooltip={isUser ? "Copy prompt" : "Copy response"}
            taskId={taskId}
            resetMode={resetMode}
            onReset={onResetMessage}
          />
          {isUser ? <TrialStartedNote messageId={item.id} /> : null}
        </ChatMessageFrame>
      );
    }
    case "question":
      return (
        <div {...rowProps}>
          <QuestionCard
            sessionId={item.sourceSessionId}
            question={questionPayload(item)}
            readOnly={!canEditTask || item.sourceSessionId !== activeSessionId}
            readOnlyLabel={item.sourceSessionId === activeSessionId ? "View only" : "Archived question"}
            {...(onAccessLoss ? { onAccessLoss } : {})}
            {...(answer ? { answer: answerPayload(answer) } : {})}
          />
        </div>
      );
    case "file":
      return (
        <div {...rowProps}>
          <FileWriteCard
            sessionId={item.sourceSessionId}
            path={item.path}
            size={item.size}
            mimeType={item.mimeType}
            deleted={item.deletedAt !== null}
            {...(onImageAnnotated ? { onImageAnnotated } : {})}
            {...(onFileClick
              ? {
                  onClick: () =>
                    onFileClick(item.path, {
                      sourceSessionId: item.sourceSessionId,
                      waitForReady: item.sourceSessionId === activeSessionId,
                    }),
                }
              : {})}
          />
        </div>
      );
    case "compact_marker":
      return (
        <div {...rowProps} className="my-2 flex items-center gap-3 text-xs text-text-muted">
          <span className="h-px flex-1 bg-border" />
          <span>Context compacted</span>
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    case "model_fallback":
      return null;
    case "error":
      return (
        <div {...rowProps}>
          <ProviderErrorMessage payload={item} createdAt={item.createdAt} />
        </div>
      );
    case "plan_card":
      return plan ? (
        <div {...rowProps}>
          <TodoListCard todos={plan.todos} />
        </div>
      ) : null;
    case "lifecycle": {
      // A lifecycle row still renders nothing on its own — EXCEPT when it
      // carries the runtime the turn actually ran on, which is provenance the
      // transcript has no other place to show, a free trial's stop notice, or
      // the provider-auth card of a turn a personal account could not run. The
      // live list skips this row once history holds it, so history draws the
      // card. History offers no retry: it lacks the full prompt (attachments,
      // skills) a lossless retry resends; the card's settings link still works.
      const providerAuthFailure = providerAuthFailureEnvelopeFromHistory(item);
      if (!item.runtimeBackend && !item.trialStop && !providerAuthFailure) return null;
      return (
        <div {...rowProps}>
          {item.runtimeBackend ? <RuntimeProvenanceLine runtime={item.runtimeBackend} /> : null}
          {item.trialStop ? (
            <div className="flex min-w-0 flex-col items-center gap-1">
              <TrialStopNote refillsAt={item.trialStop.refillsAt} endsAt={item.trialStop.endsAt} />
            </div>
          ) : null}
          {providerAuthFailure ? (
            <ProviderAuthFailureCard
              envelope={providerAuthFailure}
              taskId={taskId}
              originalPrompt={undefined}
              retryContext={undefined}
            />
          ) : null}
        </div>
      );
    }
    case "answer":
      return null;
    case "tool_group":
      return (
        <div {...rowProps}>
          <ToolGroupRow
            // A group still being written keeps its id and grows in place: same node, same open state.
            key={item.id}
            item={item}
            settled={toolGroupSettled}
            parts={toolGroupParts}
            defaultOpen={toolGroupOpen}
            endedAt={toolGroupEndedAt}
            runtime={toolGroupRuntime}
            onOpenChange={(open) =>
              onToolGroupOpenChange(
                (toolGroupParts ?? [item]).map((part) => part.id),
                open,
              )
            }
            onFileClick={onFileClick ? (path) => onFileClick(path, { sourceSessionId: item.sessionId }) : undefined}
          />
        </div>
      );
    default: {
      const _never: never = item;
      void _never;
      return null;
    }
  }
});

/**
 * The one tool group that may still have a call running: the active session's
 * newest group, while that session runs and no newer prompt started a turn
 * after it. Every other group is settled history.
 */
export function runningTailToolGroupId(
  items: readonly TaskConversationItem[],
  activeSessionId: string | null,
  status: AgentSessionStatus | null,
): string | null {
  if (activeSessionId === null || status === null || isSessionFileEditTerminal(status)) return null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.type === "tool_group" && item.sessionId === activeSessionId) return item.id;
    if (item?.type === "message" && item.role === "user" && item.sourceSessionId === activeSessionId) return null;
  }
  return null;
}

function durableUserForMessage(item: Extract<TaskConversationItem, { type: "message" }>): ChatMessageUser {
  if (!item.author || isDetachedAuthor(item.author)) return UNKNOWN_DURABLE_USER;
  return {
    id: item.author.id,
    email: "",
    name: item.author.name.trim() || "User",
    avatarUrl: item.author.avatarUrl,
  };
}

function answerPayload(
  item: Extract<TaskConversationItem, { type: "answer" }>,
): Extract<AgentEventPayload, { type: "agent_answer" }> {
  return {
    type: "agent_answer",
    questionId: item.questionId,
    selectedOptionIds: item.selectedOptionIds,
    selectedOptions: item.selectedOptions.map(({ preview, ...option }) => ({
      ...option,
      ...(preview ? { preview } : {}),
    })),
    freeText: item.freeText,
    text: item.text,
  };
}

/**
 * Whether the history list draws anything for this item. Mirrors the `null` branches of
 * `TaskConversationRow`, so day dividers and the live list's day boundary follow only drawn rows.
 */
function drawsConversationRow(
  item: TaskConversationItem,
  supersededErrorIds: ReadonlySet<string>,
  plans: ReadonlyMap<string, PlanDisplay>,
  coveredFiles: ReadonlySet<string>,
): boolean {
  switch (item.type) {
    case "model_fallback":
    case "answer":
      return false;
    case "file":
      return !coveredFiles.has(item.id);
    case "error":
      return !supersededErrorIds.has(item.id);
    case "plan_card":
      return plans.has(item.id);
    case "lifecycle":
      return Boolean(item.runtimeBackend || item.trialStop || providerAuthFailureEnvelopeFromHistory(item));
    default:
      return true;
  }
}

/** When the last history row the list actually draws was written: where the live list's days continue from. */
export function lastDrawnConversationCreatedAt(items: readonly TaskConversationItem[]): string | null {
  const supersededErrorIds = supersededConversationErrorIds(items);
  const plans = buildPlanDisplays(items);
  const coveredFiles = coveredFileRowIds(items, drawnResultCards(items, {}));
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item && drawsConversationRow(item, supersededErrorIds, plans, coveredFiles)) return item.createdAt;
  }
  return null;
}

function buildPlanDisplays(items: readonly TaskConversationItem[]): ReadonlyMap<string, PlanDisplay> {
  const epochsWithExplicitRootUsers = new Set(
    items.flatMap((item) =>
      item.type === "message" &&
      item.role === "user" &&
      ((item.author !== null && item.author !== undefined) || item.receipt !== undefined)
        ? [item.epochIndex]
        : [],
    ),
  );
  const latestTurnIdByEpoch = new Map<number, string>();
  const plansByTurn = new Map<
    string,
    {
      anchorEnvelopeId: string;
      todosByPlanId: Map<string, TodoItem>;
    }
  >();

  for (const item of items) {
    if (item.type === "message" && item.role === "user") {
      // Current root prompts carry an execution receipt or durable author.
      // Subagent user messages carry neither, so they must not split the root
      // plan. Old epochs predate both signals and retain the legacy fallback.
      if (
        !epochsWithExplicitRootUsers.has(item.epochIndex) ||
        (item.author !== null && item.author !== undefined) ||
        item.receipt !== undefined
      ) {
        latestTurnIdByEpoch.set(item.epochIndex, item.id);
      }
      continue;
    }
    if (item.type !== "plan_card" || !item.planItemId) continue;
    const turnKey = `${item.epochIndex}:${latestTurnIdByEpoch.get(item.epochIndex) ?? "legacy"}`;
    const turnPlan = plansByTurn.get(turnKey) ?? {
      anchorEnvelopeId: item.id,
      todosByPlanId: new Map<string, TodoItem>(),
    };
    turnPlan.anchorEnvelopeId = item.id;
    if (item.action === "delete" || item.status === "deleted") {
      turnPlan.todosByPlanId.delete(item.planItemId);
      plansByTurn.set(turnKey, turnPlan);
      continue;
    }
    const prior = turnPlan.todosByPlanId.get(item.planItemId);
    if (item.action === "update" && prior === undefined) continue;
    turnPlan.todosByPlanId.set(item.planItemId, {
      content: item.subject ?? prior?.content ?? "Plan item",
      activeForm: item.activeForm ?? prior?.activeForm ?? item.subject ?? "Working",
      status: item.status === "in_progress" || item.status === "completed" ? item.status : "pending",
    });
    plansByTurn.set(turnKey, turnPlan);
  }

  return new Map(
    [...plansByTurn.values()]
      .filter((plan) => plan.todosByPlanId.size > 0)
      .map((plan) => [
        plan.anchorEnvelopeId,
        { envelopeId: plan.anchorEnvelopeId, todos: [...plan.todosByPlanId.values()] },
      ]),
  );
}

function HistoryError({
  message,
  onRetry,
  testId,
}: {
  message: string;
  onRetry: () => void;
  testId: string;
}): ReactElement {
  return (
    <div className="px-3 py-6">
      <div
        className="flex flex-col items-start gap-3 rounded-md border border-warning/25 bg-warning/5 px-4 py-3"
        role="alert"
        data-testid={testId}
      >
        <p className="text-sm text-muted-foreground">{message}</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    </div>
  );
}

function TaskConversationSkeleton(): ReactElement {
  return (
    <div className="space-y-3 px-3 py-6" role="status" aria-busy="true" aria-label="Loading chat history">
      <Skeleton className="h-12 w-2/3" />
      <Skeleton className="ml-auto h-16 w-1/2" />
      <Skeleton className="h-20 w-3/4" />
    </div>
  );
}
