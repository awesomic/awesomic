import {
  type ReactElement,
  type UIEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  type AgentSessionStatus,
  interruptSession,
  type PromptAttachment,
  type SendMessageArtifactContext,
} from "@/api/agent-session";
import type { PreviewVersionSource } from "@/api/file-versions";
import { AppRuntimeRoutePanel } from "@/components/agent-runtime/app-runtime-route-panel";
import { AssignedTaskHeader } from "@/components/assigned-task/AssignedTaskHeader";
import { TaskChatComposer } from "@/components/assigned-task/TaskChatComposer";
import { useAssignedAgentSent } from "@/components/assigned-task/use-assigned-agent-sent";
import { AgentBillingNotice, useChatPlanRequired } from "@/components/billing/AgentBillingNotice";
import { PlannerComposerSlot } from "@/components/brief-planner/PlannerComposerSlot";
import { PlannerThread } from "@/components/brief-planner/PlannerThread";
import { StraightToBuildNote } from "@/components/brief-planner/StraightToBuildNote";
import { BringTalentBar } from "@/components/bring-talent/BringTalentBar";
import { BringTalentCard } from "@/components/bring-talent/BringTalentCard";
import { PreviewFullscreenOverlay } from "@/components/canvas/PreviewFullscreenOverlay";
import { PreviewPageSwitcher } from "@/components/canvas/PreviewPageSwitcher";
import { PreviewSharePopover } from "@/components/canvas/PreviewSharePopover";
import { PreviewViewportToggle } from "@/components/canvas/PreviewViewportToggle";
import { ProjectCanvas } from "@/components/canvas/ProjectCanvas";
import { MobileDeckActions } from "@/components/canvas/preview-mobile/MobileDeckActions";
import { usePhoneDeckPreview } from "@/components/canvas/preview-mobile/use-phone-deck-preview";
import { ScaledArtifactPreview } from "@/components/canvas/ScaledArtifactPreview";
import { SlideFilmstrip } from "@/components/canvas/SlideFilmstrip";
import { AgentRunStatsButton } from "@/components/chat/AgentRunStatsButton";
import { ChatConversationPanel } from "@/components/chat/ChatConversationPanel";
import { PeopleChatProvider } from "@/components/chat/chat-message-parts";
import { ChatRunningStatus, DesktopReasoningWorkspace } from "@/components/chat/DesktopReasoningWorkspace";
import {
  ResultCardActionsProvider,
  useResultPublishTarget,
} from "@/components/chat/result-card/ResultCardActionsProvider";
import { useChatSearch } from "@/components/chat/use-chat-search";
import type { ConversationRowScroller } from "@/components/chat/use-conversation-virtualizer";
import {
  latestWorkspaceImageTurnEndSeq,
  WorkspaceImagePublicationReadyProvider,
} from "@/components/chat/workspace-image-publication-ready";
import { CommentsPanel } from "@/components/comments/CommentsPanel";
import { FirstAnswerInviteCard } from "@/components/connect-model/FirstAnswerInviteCard";
import { EditToolbar } from "@/components/editor/EditToolbar";
import { FilesStatusBar } from "@/components/files/FilesStatusBar";
import { FilesWorkspace } from "@/components/files/FilesWorkspace";
import { buildFilesBreadcrumbs } from "@/components/project/generated-file-tree";
import { ProjectChatsPanel } from "@/components/project/ProjectChatsPanel";
import { ProjectFilesPanel } from "@/components/project/ProjectFilesPanel";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { AgentPromptBar } from "@/components/prompt/AgentPromptBar";
import { ChatComposerFooter } from "@/components/prompt/composer-mobile/ChatComposerFooter";
import type { ImageAttachmentSeed } from "@/components/prompt/ImageAttachmentControl";
import { CHAT_COMPOSER_PANE_CLASS } from "@/components/prompt/PromptComposerEditor";
import { ViewerComposerNotice } from "@/components/prompt/ViewerComposerNotice";
import { TaskPushPrompt } from "@/components/push/TaskPushPrompt";
import { copyWithToast } from "@/components/shared/copy-toast";
import { MobileSurfaceHeader } from "@/components/shell/nav-mobile/MobileSurfaceHeader";
import { type ChatSkillSelection, ChatSkillsPanel } from "@/components/skills/ChatSkillsPanel";
import { RightPanelToolbar } from "@/components/split-view/RightPanelToolbar";
import { SplitView } from "@/components/split-view/SplitView";
import { useIsFocusedPane } from "@/components/tabs/pane-router";
import { AgentChatStatus, AgentConversationHeader } from "@/components/task/AgentConversationHeader";
import { AgentModeEmpty } from "@/components/task/AgentModeEmpty";
import { FilesPanelTitle, SkillsPanelTitle } from "@/components/task/agent-panel-title";
import { agentPanelTitle } from "@/components/task/agent-view-items";
import { AgentViewToolbar } from "@/components/task/agent-view-toolbar";
import { ChatHeaderActions } from "@/components/task/ChatHeaderActions";
import { ChatCommentModeHeader } from "@/components/task/chat-comment-mode-header";
import { ChatEditModeHeader } from "@/components/task/chat-edit-mode-header";
import { MobileChatHeaderBar } from "@/components/task/chat-nav-mobile/MobileChatHeaderBar";
import { mobileChatViewItems } from "@/components/task/chat-nav-mobile/mobile-chat-views";
import { useMobilePanelBack } from "@/components/task/chat-nav-mobile/use-mobile-panel-back";
import { ChatViewLauncher, chatViewMenuItems } from "@/components/task/chat-view-launcher";
import { ChatViewLinkContext } from "@/components/task/chat-view-link";
import { resolveTaskComposer } from "@/components/task/resolve-task-composer";
import { SessionVersionPicker } from "@/components/task/SessionVersionPicker";
import { usePanelTabExpansion } from "@/components/task/use-panel-tab-expansion";
import { useProjectChatsPanel } from "@/components/task/use-project-chats-panel";
import { useTaskAssignedAgent } from "@/components/task-header/use-task-header";
import { Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useAgentSessionDisplayState } from "@/hooks/use-agent-session-display-state";
import { useAgentTaskBillingHold } from "@/hooks/use-agent-task-billing-hold";
import { useAgentTaskResolution } from "@/hooks/use-agent-task-resolution";
import { useAgentVideoContext } from "@/hooks/use-agent-video-context";
import { useAppRuntimeRouteAccess } from "@/hooks/use-app-runtime-route-access";
import { useAssignedTaskView } from "@/hooks/use-assigned-task-view";
import { useBriefPlanner } from "@/hooks/use-brief-planner";
import { useBringTalent } from "@/hooks/use-bring-talent";
import { useChatConversationApps } from "@/hooks/use-chat-conversation-apps";
import { useChatEditAccess } from "@/hooks/use-chat-edit-access";
import { useChatProjectCrumb } from "@/hooks/use-chat-project-crumb";
import { useChatRenameRequest } from "@/hooks/use-chat-rename-request";
import { useChatTailFollow } from "@/hooks/use-chat-tail-follow";
import { useContextCompaction } from "@/hooks/use-context-compaction";
import { useMobileEdgeSwipeBack } from "@/hooks/use-mobile-edge-swipe-back";
import { usePreviewEditPersistence } from "@/hooks/use-preview-edit-persistence";
import { usePreviewFullscreen } from "@/hooks/use-preview-fullscreen";
import { useProjectLookup } from "@/hooks/use-project-by-id";
import { useProjectDesignMdContent } from "@/hooks/use-project-design-md-content";
import { useProjectFileReadySignal } from "@/hooks/use-project-file-ready-signal";
import { useProjectHasRuntimeServer } from "@/hooks/use-project-runtime-server";
import { useSessionFiles } from "@/hooks/use-session-files";
import { useTaskAgentSelection } from "@/hooks/use-task-agent-selection";
import {
  resetTaskConversationScrollAuthority,
  useTaskConversationController,
  useTaskConversationPageActions,
  useTaskConversationScrollRestore,
} from "@/hooks/use-task-conversation";
import { useTaskNoteSend } from "@/hooks/use-task-note-send";
import { useTaskNotificationFollowing } from "@/hooks/use-task-notification-following";
import { buildTrustedPreviewAccessScopeKey, useTrustedPreviewSelection } from "@/hooks/use-trusted-preview-selection";
import { artifactContextFromRouteState } from "@/lib/agent-artifact-context";
import { resolveAgentArtifactSelection } from "@/lib/agent-artifact-selection";
import { type ModelId, modelToProvider, type ReasoningLevel } from "@/lib/agent-models";
import { resolveAgentTaskMetadata } from "@/lib/agent-task-metadata";
import { isAgentPromptExecutionDisabled, useComposerRunningStatus } from "@/lib/agent-v2-page-status";
import { AGENT_V2_SESSION_PARAM, buildAgentV2RouteSearchParams } from "@/lib/agent-v2-route-state";
import { isAppRuntimeEnabled } from "@/lib/app-runtime-access";
import {
  trialStartedNotice,
  useRefreshEligibleTrialStatus,
  useRefreshOnTrialStop,
  useTrialDailyUsed,
} from "@/lib/billing/trial-chat-states";
import {
  briefComposerPlaceholder,
  briefHoldsComposer,
  briefHoldsTurn,
  briefTakesComposer,
} from "@/lib/brief-planner/plan";
import {
  activeChatCheckpointId,
  findChatCheckpointElement,
  resolveChatCheckpointScrollState,
} from "@/lib/chat-message-checkpoints";
import { buildChatSemanticRevision } from "@/lib/chat-tail-follow";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { shouldShowContextWindowStats } from "@/lib/context-window-stats";
import type { ImageModelId } from "@/lib/image-models";
import { leavesSurfaceToFallback, readHistoryIndex } from "@/lib/mobile-history";
import { STUDIO_HOME_PATH } from "@/lib/new-task-draft";
import type { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";
import { resolveSlideArtboard } from "@/lib/presentation-canvas-helpers";
import { buildPreviewNavigation, isPresentationSlidePath } from "@/lib/preview-navigation";
import { previewTypeForPath } from "@/lib/preview-type";
import { buildPublicAgentPreviewUrl } from "@/lib/public-agent-preview-url";
import { shouldOpenSplitPanel, shouldShowViewToolbar } from "@/lib/rail-parity";
import { canEditSessionFile } from "@/lib/session-file-edit";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { runTaskConversationMutation } from "@/lib/task-conversation-access-loss";
import { renameTaskTitle } from "@/lib/task-rename";
import type { VideoModelId } from "@/lib/video-models";
import { useVideoStudioEnabled } from "@/lib/video-studio-availability";
import { AgentSessionProvider, useAgentSession } from "@/providers/AgentSessionProvider";
import { useAuthStore } from "@/stores/auth-store";
import { useBillingStore } from "@/stores/billing-store";
import {
  selectEnvelopes,
  selectLatestFileWriteSeq,
  selectRunSettledSeq,
  useChatSessionStore,
} from "@/stores/chat-session-store";
import { useCommentStore } from "@/stores/comment-store";
import { useEditStore } from "@/stores/edit-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useProjectComputerStarting } from "@/stores/project-computer-store";
import {
  isTaskConversationAccessLoss,
  type TaskConversationAccess,
  useTaskConversationContent,
  useTaskConversationStore,
} from "@/stores/task-conversation-store";
import { useActiveTaskStore, useTaskStore } from "@/stores/task-store";
import { uuid } from "@/utils/uuid";
import { AgentTaskNotFound } from "./AgentTaskNotFound";
import { AgentServerView } from "./agent-server-view";
import { FocusedChatClaim, PreviewArrowKeys } from "./agent-v2-focus-effects";
import { LazyAgentVideoRouteView, LazyProjectSettingsContent } from "./agent-v2-lazy-panels";
import { agentV2PreviewAnnotations } from "./agent-v2-preview-annotations";
import { withTaskChatSessionScope } from "./chat-session-page-scope";
import type { PreviewExportActionsProps } from "./PreviewExportActions";
import { PreviewPanelActions } from "./PreviewPanelActions";
import { ProjectSitePublishDialog } from "./ProjectSitePublishDialog";
import { useAgentV2ArtifactDiscovery } from "./use-agent-v2-artifact-discovery";
import { useAgentV2SessionFacts } from "./use-agent-v2-session-facts";
import { useAgentV2Workspace } from "./use-agent-v2-workspace";
import { buildChatFolderNavigationIntentKey } from "./use-chat-folder-navigation";
import { useChatViewActions, useChatViewRouting, useViewTabFollowsChat } from "./use-chat-view-routing";
import { usePreparedPreviewDocumentCache } from "./use-prepared-preview-document-cache";
import { usePreviewLinkRouter } from "./use-preview-link-router";
import { shouldWritePreviewFallbackPath, usePreviewRouteProbe } from "./use-preview-route-probe";
import { useSlideReorder } from "./use-slide-reorder";
import { useStuckSessionFallback } from "./use-stuck-session-fallback";

const TASK_EXCLUSIVE_PANEL_WIDTH_PX = 768;
const NO_CHECKPOINTS: never[] = [];

/**
 * v2 chat surface at `/tasks/:taskId`, inside its chat's own live session store
 * (`withTaskChatSessionScope`). AuthenticatedStudioShell owns the left rail; this
 * page renders the chat, or one of its views when opened as a view tab.
 */
export const AgentV2Page = withTaskChatSessionScope(AgentV2PageContent);
function AgentV2PageContent({ embedded = false }: { embedded?: boolean } = {}): ReactElement {
  const { taskId } = useParams<{ taskId: string }>();
  const [searchParams] = useSearchParams();
  const urlSessionId = searchParams.get(AGENT_V2_SESSION_PARAM);
  const {
    sessionId,
    sessionDiscoveryResolved,
    providerSessionId,
    providerResume,
    initialStatus,
    initialStatusEpoch,
    activeSessionProvider,
    activeSessionModel,
    activeSessionRequestedEffort,
    locallySubmittedSessionId,
    access: conversationAccess,
    callbacks,
    onSent,
    onSessionReset,
    onMessageReset,
  } = useTaskConversationController(taskId, urlSessionId);
  const followsChat = useViewTabFollowsChat();
  const assignedProvider = useTaskAssignedAgent(taskId ?? "");
  const {
    model,
    favoriteModel,
    imageModel,
    videoModel,
    setFavoriteModel,
    reasoning: effectiveReasoning,
    onModelChange,
    onReasoningChange,
    trialModelNote,
  } = useTaskAgentSelection({
    taskId,
    sessionModel: activeSessionModel,
    sessionProvider: activeSessionProvider ?? assignedProvider,
    sessionRequestedEffort: activeSessionRequestedEffort,
  });
  const authUser = useAuthStore((s) => s.user);
  const authToken = useAuthStore((s) => s.token);
  const preparedPreviewDocumentCache = usePreparedPreviewDocumentCache(sessionId, authUser?.id, authToken);
  const currentUser = useMemo(
    () =>
      authUser ? { id: authUser.id, email: authUser.email, name: authUser.name, avatarUrl: authUser.avatarUrl } : null,
    [authUser],
  );

  if (!taskId) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        Missing <code className="font-mono">taskId</code> in URL.
      </div>
    );
  }

  return (
    <AgentSessionProvider
      sessionId={providerSessionId}
      resumeAfterSeq={providerResume.afterSeq}
      initialStatus={initialStatus}
      initialStatusEpoch={initialStatusEpoch}
      callbacks={callbacks}
      shareKey={taskId}
      follow={followsChat}
    >
      {/* key={taskId}: switching chats remounts the layout, so no view state bleeds across. */}
      <AgentV2Layout
        key={taskId}
        embedded={embedded}
        taskId={taskId}
        conversationAccess={conversationAccess}
        model={model}
        favoriteModel={favoriteModel}
        imageModel={imageModel}
        videoModel={videoModel}
        onModelChange={onModelChange}
        onFavoriteModelChange={setFavoriteModel}
        reasoning={effectiveReasoning}
        onReasoningChange={onReasoningChange}
        trialModelNote={trialModelNote}
        onSent={onSent}
        onSessionReset={onSessionReset}
        onMessageReset={onMessageReset}
        currentUser={currentUser}
        preparedPreviewDocumentCache={preparedPreviewDocumentCache}
        initialStatus={initialStatus}
        sessionDiscoveryResolved={sessionDiscoveryResolved}
        liveFromSeq={providerResume.liveFromSeq}
        allowReplayCompletionSound={sessionId !== null && sessionId === locallySubmittedSessionId}
      />
    </AgentSessionProvider>
  );
}

interface LayoutProps {
  /** Inbox split renders the chat column on its own — no preview rail, split panel, or fullscreen. */
  embedded: boolean;
  taskId: string;
  conversationAccess: TaskConversationAccess | null;
  model: ModelId;
  favoriteModel: ModelId;
  imageModel: ImageModelId;
  videoModel: VideoModelId;
  onModelChange: (id: ModelId) => void;
  onFavoriteModelChange: (id: ModelId) => void;
  reasoning: ReasoningLevel;
  onReasoningChange: (level: ReasoningLevel) => void;
  /** "Switched to {model} for your free trial." under the composer, or null. */
  trialModelNote: string | null;
  onSent: (r: {
    sessionId: string;
    messageId: string;
    content: string;
    queued: boolean;
    attachments: PromptAttachment[];
    idempotencyKey?: string;
    sentAtMs?: number;
  }) => void;
  /** Reseeds the resolved session status with what an interrupt returned. */
  onSessionReset: (status: AgentSessionStatus | null) => void;
  /** Reset-to-message: also recomputes the resume point over the replaced history. */
  onMessageReset: (sessionId: string, status: AgentSessionStatus | null) => void;
  currentUser: { id: string; email: string; name: string; avatarUrl: string | null } | null;
  preparedPreviewDocumentCache: PreparedPreviewDocumentCache;
  initialStatus: AgentSessionStatus | null;
  sessionDiscoveryResolved: boolean;
  /** Seq the chat stream resumed after; older live rows never replace the loaded history. */
  liveFromSeq: number;
  allowReplayCompletionSound: boolean;
}

function AgentV2Layout({
  embedded,
  taskId,
  conversationAccess,
  model,
  favoriteModel,
  imageModel,
  videoModel,
  onModelChange,
  onFavoriteModelChange,
  reasoning,
  onReasoningChange,
  trialModelNote,
  onSent,
  onSessionReset,
  onMessageReset,
  currentUser,
  preparedPreviewDocumentCache,
  initialStatus,
  sessionDiscoveryResolved,
  liveFromSeq,
  allowReplayCompletionSound,
}: LayoutProps): ReactElement {
  const { sessionId, isReplayComplete, resumeFailure } = useAgentSession();
  const { fallbackStatus, refresh: refreshSessionStatus } = useStuckSessionFallback(taskId, conversationAccess);
  // `useAgentSessionDisplayState` owns the visible status and every interaction
  // gated by it, so the badge, chime, stats, and composer cannot disagree about
  // whether the agent is still working.
  const displayStateOwner = useAgentSessionDisplayState({ fallbackStatus, initialStatus, allowReplayCompletionSound });
  const baseDisplayState = displayStateOwner.base;
  // Durable chat loading is task REST state only. Provider replay/epoch changes
  // may update active overlays, but never hide an already-known task timeline.
  const taskConversation = useTaskConversationContent(taskId);
  const retryTaskConversation = useTaskConversationStore((s) => s.loadLatest);
  const denyTaskAccess = useTaskConversationStore((s) => s.denyTaskAccess);
  const setTaskConversationScroll = useTaskConversationStore((s) => s.setScrollState);
  const storeSessionId = useChatSessionStore((s) => s.sessionId);
  const chatHistoryLoading =
    taskConversation === null ||
    taskConversation.loadState === "idle" ||
    taskConversation.loadState === "initial_loading";
  const conversationExecutionDisabled =
    conversationAccess === null || chatHistoryLoading || taskConversation?.accessDenied === true;
  const authorizedTaskScopeKey =
    conversationAccess && !taskConversation?.accessDenied
      ? buildTrustedPreviewAccessScopeKey(taskId, conversationAccess.principalKey, conversationAccess.generation)
      : null;
  const handleTaskConversationAccessLoss = useCallback(
    (error: unknown) => {
      if (
        !conversationAccess ||
        taskConversation?.stateGeneration === undefined ||
        !isTaskConversationAccessLoss(error)
      ) {
        return false;
      }
      return denyTaskAccess(taskId, conversationAccess, taskConversation.stateGeneration);
    },
    [conversationAccess, denyTaskAccess, taskConversation?.stateGeneration, taskId],
  );
  const mobileViewport = useMobileViewport();
  const videoStudioEnabled = useVideoStudioEnabled();
  const routing = useChatViewRouting({ mobileViewport, embedded });
  const {
    routeState,
    explicitSessionId,
    mode,
    setMode,
    selectorPath,
    setSelectorPath,
    updateRouteState,
    updatePanelRouteState,
    canLeaveCanonicalRef,
    canLeaveVideoMode,
    filesView,
    setFilesView,
    selectPreviewPath,
    chatShellRef,
    chatBehindFullView,
  } = routing;
  const artifactDiscovery = useAgentV2ArtifactDiscovery(sessionId, mode);
  // A hoisting chat's artifact is the one in the view beside it, not its own (bare) address.
  const promptArtifactContext = useMemo<SendMessageArtifactContext | null>(
    () => artifactContextFromRouteState(routing.contextRouteState, artifactDiscovery.previews),
    [artifactDiscovery.previews, routing.contextRouteState],
  );
  const [interrupting, setInterrupting] = useState(false);
  const [skillsSelected, setSkillsSelected] = useState<ChatSkillSelection | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  // The generation the user is viewing — comments are stamped with and filtered
  // by it, so a new generation never inherits an older version's comments.
  // null = latest (default). Shared by the chat and its preview pane.
  const pinnedVersion = useCommentStore((s) => s.pinnedGeneration[taskId] ?? null);
  // A pinned historical file version (project_file_versions) that drives the
  // preview to render that snapshot; null = latest live file. Separate axis from
  // `pinnedVersion` (comment generation) — while a non-latest version is pinned,
  // comment + edit mode are disabled (they only apply to the latest file).
  const [versionSource, setVersionSource] = useState<PreviewVersionSource | null>(null);
  const [imageAttachmentSeed, setImageAttachmentSeed] = useState<ImageAttachmentSeed | null>(null);

  useEffect(() => {
    if (mode !== "skills") setSkillsSelected(null);
  }, [mode]);

  const [activityOpen, setActivityOpen] = useState(false);
  const [publishDialogOpen, setPublishDialogOpen] = useState(false);
  // A result card's Publish names its own file; the preview panel's Publish uses the open preview.
  const resultPublish = useResultPublishTarget(useCallback(() => setPublishDialogOpen(true), []));
  // Set only when the phone deck header's Publish left fullscreen to show the dialog.
  const [publishLeftFullscreen, setPublishLeftFullscreen] = useState(false);
  const location = useLocation();
  const navigationType = useNavigationType();
  const envelopes = useChatSessionStore(selectEnvelopes);
  const streamFailed = resumeFailure !== null;
  const replayPending = sessionId !== null && !isReplayComplete;
  const liveWindow = useMemo(
    () => ({ liveFromSeq, streamFailed, replayPending }),
    [liveFromSeq, streamFailed, replayPending],
  );
  const {
    workPreviews,
    hasActiveWorkPreview,
    openQuestion,
    visibleTaskConversation,
    durableConversationEnvelopeIds,
    searchItems,
    chatCheckpoints,
    settlementNotices,
  } = useChatConversationApps(taskConversation, envelopes, baseDisplayState.status, liveWindow);
  const chatSemanticRevision = useMemo(() => buildChatSemanticRevision(workPreviews), [workPreviews]);
  const [activeCheckpointId, setActiveCheckpointId] = useState<string | null>(null);
  const files = useSessionFiles();
  const latestFileWriteSeq = useChatSessionStore(selectLatestFileWriteSeq);
  const runSettledSeq = useChatSessionStore(selectRunSettledSeq);
  const requestedSessionId = explicitSessionId ?? sessionId;
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatContentRef = useRef<HTMLDivElement | null>(null);
  const checkpointMeasureFrameRef = useRef<number | null>(null);
  const explicitCheckpointSelectionRef = useRef<string | null>(null);
  const chatHistoryRowsRef = useRef<ConversationRowScroller | null>(null);
  const followChatTailRef = useRef(taskConversation?.followsTail ?? true);
  const autoScrolledTaskRef = useRef<string | null>(null);
  const scrollAuthorityScopeRef = useRef(authorizedTaskScopeKey);
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const fullscreenPreviewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const fullscreenTriggerRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    if (scrollAuthorityScopeRef.current === authorizedTaskScopeKey) return;
    scrollAuthorityScopeRef.current = authorizedTaskScopeKey;
    resetTaskConversationScrollAuthority({
      explicitCheckpointSelectionRef,
      followChatTailRef,
      autoScrolledTaskRef,
      scrollerRef: chatScrollRef,
    });
    setActiveCheckpointId(null);
  }, [authorizedTaskScopeKey]);

  useEffect(() => {
    const selectedCheckpointId = explicitCheckpointSelectionRef.current;
    if (selectedCheckpointId && !chatCheckpoints.some((checkpoint) => checkpoint.id === selectedCheckpointId)) {
      explicitCheckpointSelectionRef.current = null;
    }
    setActiveCheckpointId((current) =>
      current && chatCheckpoints.some((checkpoint) => checkpoint.id === current)
        ? current
        : (chatCheckpoints.at(-1)?.id ?? null),
    );
  }, [chatCheckpoints]);

  useEffect(
    () => () => {
      if (checkpointMeasureFrameRef.current !== null) {
        window.cancelAnimationFrame(checkpointMeasureFrameRef.current);
      }
    },
    [],
  );
  const isCommentMode = useCommentStore((s) => s.commentModeTaskId === taskId);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const isEditMode = useEditStore((s) => s.editModeTaskId === taskId);
  const setEditMode = useEditStore((s) => s.setEditMode);
  const chatTailFollow = useChatTailFollow({
    scrollerRef: chatScrollRef,
    contentRef: chatContentRef,
    sessionKey: authorizedTaskScopeKey ?? `task:${taskId}:unavailable`,
    semanticRevision: chatSemanticRevision,
    disabled: isCommentMode || isEditMode || chatBehindFullView,
  });
  const isFocusedPane = useIsFocusedPane();
  const chatSearch = useChatSearch({
    taskId,
    // Every loaded row either view draws: while the live view owns a turn, the
    // timeline leaves that turn's settled replies to it.
    items: searchItems,
    hasEarlier: Boolean(taskConversation?.hasMore),
    scrollerRef: chatScrollRef,
    contentRef: chatContentRef,
    rowScrollerRef: chatHistoryRowsRef,
    pauseFollowing: chatTailFollow.pauseFollowing,
    shortcutEnabled: isFocusedPane,
  });
  useTaskConversationScrollRestore({
    taskId,
    scopeKey: authorizedTaskScopeKey,
    ready: taskConversation !== null,
    hidden: isCommentMode || isEditMode || chatBehindFullView,
    scrollerRef: chatScrollRef,
    followChatTailRef,
    autoScrolledTaskRef,
    pauseFollowing: chatTailFollow.pauseFollowing,
  });
  // Sending is the clearest "show me live" there is: wherever the reader had
  // scrolled, their own message and the reply after it belong on screen.
  const handleSent = useCallback<LayoutProps["onSent"]>(
    (result) => {
      chatTailFollow.backToLive();
      onSent(result);
    },
    [chatTailFollow.backToLive, onSent],
  );
  // Bumps once when a visual-editor session persists its single source write —
  // that write doesn't emit a file_write SSE, so it drives the files/version
  // refresh below on its own.
  const editPersistSeq = useEditStore((s) => s.persistWriteSeq);
  const canUndo = useEditStore((s) => s.past.length > 0);
  const canRedo = useEditStore((s) => s.future.length > 0);
  const editUndo = useEditStore((s) => s.undo);
  const editRedo = useEditStore((s) => s.redo);
  // Comment-mode and edit-mode both replace the chat column — keep them mutually
  // exclusive. Entering comment-mode exits edit-mode (the reverse is enforced in
  // the Edit toggle, which clears comment-mode before entering).
  useEffect(() => {
    if (isCommentMode && isEditMode) setEditMode(false);
  }, [isCommentMode, isEditMode, setEditMode]);
  // Comment + edit mode apply to the latest live file only; pinning a historical
  // version exits either mode so the user can't stamp comments/edits on a snapshot.
  useEffect(() => {
    if (versionSource === null) return;
    if (isCommentMode) setCommentMode(false, taskId);
    if (isEditMode) setEditMode(false);
  }, [versionSource, isCommentMode, isEditMode, setCommentMode, setEditMode, taskId]);
  const focusComment = useCommentStore((s) => s.focusComment);
  const fetchComments = useCommentStore((s) => s.fetchComments);
  const commentFilter = useCommentStore((s) => s.commentFilter);
  const setCommentFilter = useCommentStore((s) => s.setCommentFilter);
  const viewport = usePreviewStore((s) => s.viewport);
  const { isFullscreen, setFullscreen } = usePreviewFullscreen();
  const { previews } = artifactDiscovery;
  const { projectFileReadySignal, signalProjectFileReady } = useProjectFileReadySignal();
  const { allowUnlistedSelectedPath, previewSessionId, openPreviewPath, handleChatFileClick, pendingFileOpen } =
    useTrustedPreviewSelection({
      accessScopeKey: authorizedTaskScopeKey,
      sessionId,
      selectedPath: selectorPath,
      files,
      discovery: artifactDiscovery,
      projectFileReadySignal,
      onOpenPath: selectPreviewPath,
      onAccessLoss: handleTaskConversationAccessLoss,
    });
  const previewFilePaths = useMemo(
    () =>
      storeSessionId === sessionId
        ? [...files.values()].filter((file) => file.deletedAt === null).map((file) => file.path)
        : [],
    [files, sessionId, storeSessionId],
  );
  const artifactSelection = useMemo(
    () =>
      resolveAgentArtifactSelection({
        discovery: artifactDiscovery,
        selectedPath: selectorPath,
        files,
        allowUnlistedSelectedPath,
        // Only the files this chat's own session wrote: the store can briefly hold the previous chat's.
        chatWrites: storeSessionId === sessionId ? files : null,
      }),
    [allowUnlistedSelectedPath, artifactDiscovery, files, selectorPath, sessionId, storeSessionId],
  );
  usePreviewRouteProbe({
    mode,
    routeMode: routeState.mode,
    routeFilePath: routeState.filePath,
    explicitSessionId,
    sessionId,
    sessionDiscoveryResolved,
    files,
    selection: artifactSelection,
    selectorPath,
    setSelectorPath,
    allowUnlistedSelectedPath,
    pendingFileOpen,
    handleChatFileClick,
    updateRouteState,
  });
  const activePreviewPath = artifactSelection.previewPath;
  const activeBundleDownloads = artifactSelection.downloads;
  const isHtmlPreview = previewTypeForPath(activePreviewPath) === "html";
  const isPresentationPreview = activePreviewPath ? isPresentationSlidePath(activePreviewPath) : false;
  // Full workspace-relative path (matches project_files.name) so multi-page
  // sites and decks resolve the right file — a bare leaf name collides across
  // every page/slide's index.html.
  const previewFilePath = activePreviewPath;
  const viewingHistory = versionSource !== null;
  const viewingArchivedSession = previewSessionId !== null && previewSessionId !== sessionId;

  // The pinned version belongs to a specific file; switching the previewed file
  // returns to its latest live content.
  // biome-ignore lint/correctness/useExhaustiveDependencies: activePreviewPath is the change trigger, not read in the body
  useEffect(() => {
    setVersionSource(null);
  }, [activePreviewPath]);
  // Edits are saved to the page they were made on; editing follows the page on screen.
  // This chat can be mounted in two panes at once, so the session is owned (and
  // saved) by the instance whose Edit toggle started it.
  const editOwnerId = useId();
  const ownsEditSession = useEditStore((s) => s.editOwnerId === editOwnerId);
  usePreviewEditPersistence(sessionId, activePreviewPath, isHtmlPreview, editOwnerId);

  const task = useTaskStore((s) => s.tasks.find((t) => t.id === taskId) ?? null);
  const { directTaskDetail, taskConfirmedAbsent, taskLookupSettled } = useAgentTaskResolution(taskId, task);
  const billingHold = useAgentTaskBillingHold(task, directTaskDetail);
  const billingStatus = useBillingStore((s) => s.status);
  const fetchBillingStatus = useBillingStore((s) => s.fetchStatus);
  const trialUsedUp = useTrialDailyUsed(billingStatus, fetchBillingStatus);
  useRefreshOnTrialStop(envelopes, fetchBillingStatus);
  useRefreshEligibleTrialStatus(
    billingStatus,
    fetchBillingStatus,
    taskId,
    envelopes.some((envelope) => envelope.content.type === "lifecycle"),
  );
  const trialStarted = useMemo(
    () =>
      trialStartedNotice({
        status: billingStatus,
        taskId,
        items: taskConversation?.items ?? [],
        hasMore: taskConversation?.hasMore ?? false,
        historyLoaded: !chatHistoryLoading,
        envelopes,
      }),
    [billingStatus, chatHistoryLoading, envelopes, taskConversation?.hasMore, taskConversation?.items, taskId],
  );
  const planRequired = useChatPlanRequired(billingHold, trialUsedUp);
  const assignedView = useAssignedTaskView({ taskId, task, directTaskDetail, viewerId: currentUser?.id ?? null });
  const sendNote = useTaskNoteSend({
    taskId,
    access: conversationAccess,
    sessionId,
    author: currentUser,
    onSend: chatTailFollow.backToLive,
  });
  const handleAssignedAgentSent = useAssignedAgentSent(handleSent, assignedView?.setComposerMode);
  const navigate = useNavigate();
  const setActiveTaskId = useActiveTaskStore((s) => s.setActiveTaskId);
  const metadata = useMemo(
    () => resolveAgentTaskMetadata({ taskId, task, detail: directTaskDetail }),
    [directTaskDetail, task, taskId],
  );
  const projectId = metadata.projectId;
  // Bring a Talent (#4909): only in an Agent chat, never in a person-assigned one.
  const bringTalent = useBringTalent(taskId, projectId ?? null, assignedView === null);
  // The project's own server: `null` while the read is in flight.
  const hasServer = useProjectHasRuntimeServer(projectId ?? null);
  const { promptVideoContext, prepareVideoContext } = useAgentVideoContext(projectId, routing.contextRouteState);
  const { project, settled: projectReadSettled } = useProjectLookup(projectId);
  const designMdContent = useProjectDesignMdContent(projectId);
  const taskMetadataResolved = task !== null || directTaskDetail !== null;
  // A confirmed 404 for a task not (yet) in the local store — see the
  // `taskConfirmedAbsent` fetch effect below. `task` can only be non-null
  // here from the local list, so any later local arrival (e.g. an SSE-driven
  // task creation) still wins over a stale absent flag.
  const taskConfirmedNotFound = task === null && taskConfirmedAbsent;
  const projectCrumb = useChatProjectCrumb({ taskMetadataResolved, projectId, project, projectReadSettled });

  const authUser = useAuthStore((s) => s.user);
  const composerChoice = resolveTaskComposer({
    chatV1: isChatV1Enabled(authUser),
    taskMetadataSettled: taskMetadataResolved || taskLookupSettled,
    assigned: assignedView !== null,
  });
  const authAccessGeneration = useAuthStore((s) => s.accessGeneration);
  const taskNotification = useTaskNotificationFollowing({
    taskId,
    following: task?.notificationFollowing ?? directTaskDetail?.notificationFollowing ?? false,
    identityKey: `${authUser?.id ?? "anonymous"}:${authAccessGeneration}`,
  });
  const showAppPanel = isAppRuntimeEnabled(authUser);
  const appRuntimeRouteAccess = useAppRuntimeRouteAccess({
    mode,
    enabled: showAppPanel,
    sessionId,
    sessionDiscoveryResolved,
  });
  const existingAppRuntime = appRuntimeRouteAccess.hasExistingRuntime;
  const canEdit = project?.currentUserCanEdit ?? false;
  const { chatEditAccess, canEditChat, compactionEditPermission } = useChatEditAccess({
    projectId,
    taskMetadataResolved,
    projectCanEdit: project ? project.currentUserCanEdit : null,
  });
  const rename = useChatRenameRequest({ canEdit, projectId, mobileViewport, embedded, isCommentMode });
  const {
    loadedSkills,
    sessionSpendUsd,
    sessionSandboxComputeSpendUsd,
    versionCount,
    versions,
    contextWindow,
    runCounts,
    compacting,
    compactionState,
    runCompactionAction,
  } = useContextCompaction({
    taskId,
    sessionId,
    requestedSessionId,
    storeSessionId,
    envelopes,
    items: taskConversation?.items,
    runSettledSeq,
    sessionStatus: baseDisplayState.status,
    editPermission: compactionEditPermission,
    projectArchived: project?.status === "archived",
    handleSessionDetailsAccessLoss: handleTaskConversationAccessLoss,
  });
  const displayState = displayStateOwner.withLocalCompacting(compacting);
  // Only a queued or running turn may still hand files to the project. A
  // question's `awaiting_user` and a Stop's `interrupted` are not busy, but both
  // arrive before the turn's sync: images look again at each turn-ending event,
  // including the settlement's own event written after that sync.
  const agentTurnBusy = displayState.isAgentTurnBusy;
  const imageTurnEndSeq = useMemo(() => latestWorkspaceImageTurnEndSeq(envelopes), [envelopes]);
  const imagePublicationTurn = useMemo(
    () => (sessionId ? { sessionId, busy: agentTurnBusy, endSeq: imageTurnEndSeq } : null),
    [sessionId, agentTurnBusy, imageTurnEndSeq],
  );
  // The planning step (AWE-243): the chat adopts the session the build opened.
  const briefPlanner = useBriefPlanner(taskId, handleSent);
  // A held task never ran: its header says so instead of the idle session's "Finished".
  const headerStatusProps = {
    origin: metadata.externalOrigin,
    display: displayState,
    overrideLabel: billingHold.held ? "On hold" : null,
    assignedDone: assignedView ? assignedView.done : null,
    hideUnstarted: (isChatV1Enabled(authUser) && sessionDiscoveryResolved) || briefHoldsTurn(briefPlanner.plan),
  };
  const {
    artifactVersion,
    latestVersion,
    versionPathFor,
    runStats,
    hasAgentTurn,
    runningStartedAtMs,
    hasSettledCurrentTurn,
    contextStats,
  } = useAgentV2SessionFacts({
    items: taskConversation?.items,
    sessionId: requestedSessionId,
    envelopes,
    pinnedVersion,
    versionCount,
    versions,
    contextWindow,
    runCounts,
    sessionSpendUsd,
    status: displayState.status,
    model,
    designMdContent,
    compactionState,
  });
  const composerRunning = useComposerRunningStatus(runningStartedAtMs, displayState, hasSettledCurrentTurn);
  const replaceRouteFolderPath = useCallback(
    (folderPath: string | null) => updateRouteState({ mode: "files", folderPath }, { replace: true }),
    [updateRouteState],
  );
  const {
    workspace,
    fileMutationsReady,
    projectFilesRefreshVersion,
    requestProjectDetails,
    reconcileProjectFiles,
    activeFilesLocation,
    filesFolders,
    navigateToRealFolder,
    navigateToVirtualPath,
    workspaceTargetKind,
    handleChatFilesTargetClick,
    cancelPendingFolderOpen,
    resolvingPath,
  } = useAgentV2Workspace({
    projectId,
    taskId,
    canEdit,
    sessionId,
    fetchComments,
    signalProjectFileReady,
    latestFileWriteSeq,
    runSettledSeq,
    editPersistSeq,
    status: displayState.status,
    routeMode: routeState.mode,
    activityOpen,
    routeFilePath: routeState.filePath,
    canLeaveVideoMode,
    setMode,
    setSelectorPath,
    updatePanelRouteState,
    filesViewOpen: routeState.mode === "files",
    routeFolderPath: routeState.folderPath,
    replaceRouteFolderPath,
  });
  // A tapped link the resolver is still looking up shows the same "Opening…" state as a preview open.
  const chatLinkOpenState = resolvingPath ? { kind: "opening" as const, path: resolvingPath } : pendingFileOpen;
  const { taskTitle, shownTaskTitle } = metadata;
  const legacyArtifact = metadata.legacyArtifact;
  const projectComputerStarting = useProjectComputerStarting(projectId);
  const promptExecutionDisabled = isAgentPromptExecutionDisabled({
    isComposerDisabled: displayState.isComposerDisabled || briefHoldsComposer(briefPlanner),
    conversationExecutionDisabled,
    canEditTask: canEditChat,
    planRequired,
  });
  const {
    loadEarlierConversation: handleLoadEarlierConversation,
    resetConversationMessage: handleResetConversationMessage,
  } = useTaskConversationPageActions({
    taskId,
    access: conversationAccess,
    canEdit: canEditChat,
    sessionId,
    onAccessLoss: handleTaskConversationAccessLoss,
    onMessageReset,
  });
  const canEditSessionMarkdown = canEditSessionFile({
    sessionId,
    status: displayState.status,
    viewingHistory,
    viewingArchivedSession,
    currentUserCanEditTask: canEditChat,
  });

  const renameChat = useCallback(
    (next: string) => {
      if (!taskId) return;
      void renameTaskTitle(taskId, next).catch(() => {});
    },
    [taskId],
  );
  const basePreviewNavigation = useMemo(
    () =>
      buildPreviewNavigation(previews, activePreviewPath, {
        authoritativeBundleRoot: artifactSelection.activeBundleRoot,
        slidePathAuthority: artifactDiscovery.slidePathAuthority,
        fallbackFilePaths: previewFilePaths,
      }),
    [
      activePreviewPath,
      artifactDiscovery.slidePathAuthority,
      artifactSelection.activeBundleRoot,
      previewFilePaths,
      previews,
    ],
  );
  const slideReorderEnabled = Boolean(
    sessionId &&
      !displayState.isBusy &&
      !viewingHistory &&
      authUser &&
      (authUser.role === "admin" ||
        (task?.createdBy ?? directTaskDetail?.createdBy) === authUser.id ||
        (authUser.teamId !== null && (project?.teamId ?? directTaskDetail?.teamId) === authUser.teamId)),
  );
  const slideReorder = useSlideReorder({
    sessionId,
    navigation: basePreviewNavigation,
    enabled: slideReorderEnabled,
  });
  const previewNavigation = useMemo(
    () =>
      buildPreviewNavigation(previews, activePreviewPath, {
        authoritativeBundleRoot: artifactSelection.activeBundleRoot,
        slidePathAuthority: artifactDiscovery.slidePathAuthority,
        fallbackFilePaths: previewFilePaths,
        orderedSlidePaths: slideReorder.orderedPaths,
      }),
    [
      activePreviewPath,
      artifactDiscovery.slidePathAuthority,
      artifactSelection.activeBundleRoot,
      previewFilePaths,
      previews,
      slideReorder.orderedPaths,
    ],
  );
  const phoneDeck = usePhoneDeckPreview({
    previews,
    selectedPath: activePreviewPath,
    authoritativeBundleRoot: artifactSelection.activeBundleRoot,
    slidePathAuthority: artifactDiscovery.slidePathAuthority,
    fallbackFilePaths: previewFilePaths,
    orderedSlidePaths: slideReorder.orderedPaths,
    isHtmlPreview,
  });
  // Slide decks render on a fixed artboard in the split preview so they keep
  // their canonical aspect (contain-fit) instead of stretching to the panel.
  // Aspect defaults to 16:9 — the manifest's 9:16 flag isn't plumbed to this
  // surface (most decks are 16:9); resolveSlideArtboard is the seam to pass it
  // through once it is. `null` for pages / landing / non-slide previews.
  const slideArtboard = useMemo(
    () => (previewNavigation?.kind === "slide" ? resolveSlideArtboard(null) : null),
    [previewNavigation?.kind],
  );
  // Bottom slide filmstrip: split view only (never fullscreen), slide decks with
  // more than one slide. `slideArtboard` is non-null exactly when kind==="slide".
  const showSlideFilmstrip =
    previewNavigation?.kind === "slide" && previewNavigation.total > 1 && slideArtboard !== null;
  // Preview share targets the chatless /share route, not the in-app preview
  // tab — the recipient sees only the preview, never the chat (§37.5).
  const previewShareUrl = useMemo(() => {
    if (mode !== "preview" || !previewSessionId || !activePreviewPath) return null;
    return buildPublicAgentPreviewUrl(window.location.origin, previewSessionId, activePreviewPath);
  }, [activePreviewPath, mode, previewSessionId]);

  const chatShareUrl = useMemo(() => `${window.location.origin}/tasks/${taskId}`, [taskId]);
  const handleCopyChatLink = useCallback(() => {
    void copyWithToast(chatShareUrl, "Chat link copied");
  }, [chatShareUrl]);

  // Fullscreen belongs to the instance that opened it, and closes with it. Which
  // chat is the window's active one follows pane focus (`FocusedChatClaim`).
  useEffect(() => () => setFullscreen(false), [setFullscreen]);

  const handlePreviewPathChange = useCallback(
    (path: string) => {
      setPreviewPath(path);
      const write = shouldWritePreviewFallbackPath({
        mode,
        routeMode: routeState.mode,
        routeFilePath: routeState.filePath,
        selectorPath,
        path,
      });
      if (write) updateRouteState({ mode: "preview", filePath: path }, { replace: true });
    },
    [mode, routeState.filePath, routeState.mode, selectorPath, updateRouteState],
  );

  // The chat is always present; mode !== "chat" means the right split panel is
  // open on that tab. Hiding the split returns to full-screen chat. The App
  // panel waits for the app it would show and the Server panel for the chat's
  // project — `shouldOpenSplitPanel` holds both rules.
  const isSplitOpen = shouldOpenSplitPanel({ mode, projectId, hasServer, showAppPanel, existingAppRuntime });

  const hideSplitViaRef = useCallback(() => routing.hideSplitRef.current(), [routing.hideSplitRef]);
  const mobilePanelBack = useMobilePanelBack({
    isMobile: mobileViewport,
    isSplitOpen,
    routeIsPreview: routeState.mode === "preview",
    isPreview: mode === "preview",
    navigationType,
    canLeave: canLeaveVideoMode,
    hideSplit: hideSplitViaRef,
    setFullscreen,
  });

  // A cold PWA launch or a shared link has no previous entry to pop, so the
  // fallback is the studio home (Recents once the user has a chat), not the
  // breadcrumb's project page.
  const leaveChat = useCallback(() => {
    if (leavesSurfaceToFallback({ locationKey: location.key, historyIndex: readHistoryIndex() })) {
      navigate(STUDIO_HOME_PATH, { viewTransition: true });
      return;
    }
    navigate(-1);
  }, [location.key, navigate]);

  const popChat = useMobileEdgeSwipeBack({
    enabled: mobileViewport && !embedded && !isSplitOpen && !isFullscreen && !isCommentMode && !isEditMode,
    targetRef: chatShellRef,
    onBack: leaveChat,
  });

  const {
    visibility: viewVisibility,
    views: chatViews,
    handleModeChange,
    handleOpenPublishing,
    applyHideSplit,
    handleHideSplit,
    toggleView,
    shortcutsTabId,
    viewTabClose,
    innerViewTabs,
    openFullscreenTab,
    standaloneView,
    handleNewChat,
    handleOpenApps,
    handleOpenCommentSet,
  } = useChatViewActions({
    routing,
    taskId,
    projectId,
    hasServer,
    taskTitle,
    showAppPanel,
    taskMetadataResolved,
    existingAppRuntime,
    previewRoutePath: artifactSelection.routePath,
    previewPath,
    cancelPendingFolderOpen,
    mobilePanelBack,
    latestVersion,
    versionPathFor,
  });

  const { panelProps: projectChatsPanelProps, openProjectChats } = useProjectChatsPanel({
    projectId,
    mode,
    mobileViewport,
    hideSplit: handleHideSplit,
    changeMode: handleModeChange,
  });

  // Clicking a composer chip locates its comment on the preview. If the preview
  // pane is closed (chat-only), open it on the comment's file first so the pin
  // has somewhere to render; focusComment then scrolls to + shows it.
  const handleLocateComment = useCallback(
    (commentId: string) => {
      if (mode === "chat") {
        const list = taskId ? useCommentStore.getState().comments[taskId] : undefined;
        const target = list?.find((c) => c.id === commentId)?.targetPath;
        const path = target ?? activePreviewPath ?? artifactSelection.preferredPreviewPath ?? null;
        if (path) openPreviewPath(path);
      }
      focusComment(commentId);
    },
    [mode, taskId, activePreviewPath, artifactSelection.preferredPreviewPath, openPreviewPath, focusComment],
  );

  const openPreviewLink = usePreviewLinkRouter({
    projectId,
    workspaceTargetKind,
    openFile: openPreviewPath,
    openFolder: handleChatFilesTargetClick,
    leaveFullscreen: () => setFullscreen(false),
    navigationKey: buildChatFolderNavigationIntentKey(routeState.mode, routeState.filePath),
  });

  const navigatePreview = useCallback(
    (direction: "previous" | "next") => {
      if (!previewNavigation) return;
      const path = direction === "previous" ? previewNavigation.previousPath : previewNavigation.nextPath;
      if (path) openPreviewPath(path);
    },
    [openPreviewPath, previewNavigation],
  );

  const handleImageAnnotated = useCallback(
    ({ sourceFile, maskFile }: { sourceFile: File; maskFile: File | null }) => {
      setImageAttachmentSeed({ id: uuid(), file: sourceFile, maskFile });
      setMode("chat");
      setSelectorPath(null);
      updatePanelRouteState({ mode: "chat", filePath: null });
    },
    [setMode, setSelectorPath, updatePanelRouteState],
  );

  const handleCheckpointSelect = useCallback(
    (messageId: string) => {
      const scroller = chatScrollRef.current;
      if (!scroller) return;
      // An older prompt may sit outside the windowed history: the timeline scrolls to it by index.
      const target = findChatCheckpointElement(scroller, messageId);
      const historyRows = chatHistoryRowsRef.current;
      if (!target && !historyRows) return;

      const isLatest = chatCheckpoints.at(-1)?.id === messageId;
      explicitCheckpointSelectionRef.current = isLatest ? null : messageId;
      setActiveCheckpointId(messageId);
      setActivityOpen(false);
      if (isLatest) {
        chatTailFollow.backToLive();
      } else {
        chatTailFollow.pauseFollowing();
        if (target) target.scrollIntoView({ behavior: chatTailFollow.explicitScrollBehavior, block: "center" });
        else historyRows?.scrollToItem(messageId);
      }
    },
    [chatCheckpoints, chatTailFollow.backToLive, chatTailFollow.explicitScrollBehavior, chatTailFollow.pauseFollowing],
  );

  const handleRetryConversation = useCallback(() => {
    if (!conversationAccess) return;
    void retryTaskConversation(taskId, conversationAccess);
  }, [conversationAccess, retryTaskConversation, taskId]);

  const releaseExplicitCheckpointSelection = useCallback(() => {
    explicitCheckpointSelectionRef.current = null;
    chatTailFollow.cancelProgrammaticFollow();
  }, [chatTailFollow.cancelProgrammaticFollow]);

  const updateChatFollowState = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const scroller = event.currentTarget;
      const selectedCheckpointId = explicitCheckpointSelectionRef.current;
      const selectedCheckpointExists =
        selectedCheckpointId !== null && chatCheckpoints.some((checkpoint) => checkpoint.id === selectedCheckpointId);
      if (selectedCheckpointId && !selectedCheckpointExists) {
        explicitCheckpointSelectionRef.current = null;
      }
      const isNearTail = chatTailFollow.handleScroll(scroller, selectedCheckpointExists);
      const scrollState = resolveChatCheckpointScrollState({
        selectedCheckpointId: selectedCheckpointExists ? selectedCheckpointId : null,
        latestCheckpointId: chatCheckpoints.at(-1)?.id ?? null,
        isNearTail,
      });
      followChatTailRef.current = scrollState.followsTail;
      if (conversationAccess) {
        setTaskConversationScroll(taskId, conversationAccess, {
          scrollTop: scroller.scrollTop,
          followsTail: scrollState.followsTail,
        });
      }

      if (!scrollState.shouldMeasure) {
        if (checkpointMeasureFrameRef.current !== null) {
          window.cancelAnimationFrame(checkpointMeasureFrameRef.current);
          checkpointMeasureFrameRef.current = null;
        }
        setActiveCheckpointId(scrollState.activeCheckpointId);
        return;
      }

      if (checkpointMeasureFrameRef.current !== null) return;
      checkpointMeasureFrameRef.current = window.requestAnimationFrame(() => {
        checkpointMeasureFrameRef.current = null;
        setActiveCheckpointId(activeChatCheckpointId(scroller, chatCheckpoints));
      });
    },
    [chatCheckpoints, chatTailFollow.handleScroll, conversationAccess, setTaskConversationScroll, taskId],
  );

  const interrupt = useCallback(async () => {
    if (!sessionId) return;
    const priorStatus = baseDisplayState.status;
    setInterrupting(true);
    onSessionReset("interrupted");
    try {
      const response = await runTaskConversationMutation(
        () => interruptSession(sessionId),
        handleTaskConversationAccessLoss,
      );
      onSessionReset(response.status ?? "interrupted");
    } catch (error) {
      onSessionReset(priorStatus);
      if (!isTaskConversationAccessLoss(error)) {
        toast.error("Couldn't stop the agent — please try again");
      }
    } finally {
      setInterrupting(false);
      refreshSessionStatus();
    }
  }, [baseDisplayState.status, handleTaskConversationAccessLoss, onSessionReset, sessionId, refreshSessionStatus]);

  const panelTitle = agentPanelTitle(mode);
  const filesCrumbs = useMemo(
    () =>
      mode === "files" && activeFilesLocation && filesFolders
        ? buildFilesBreadcrumbs(activeFilesLocation, filesFolders).slice(1)
        : [],
    [activeFilesLocation, filesFolders, mode],
  );
  const panelTitleNode =
    filesCrumbs.length > 0 ? (
      <FilesPanelTitle
        crumbs={filesCrumbs}
        onOpenRoot={() => projectId && navigateToRealFolder(projectId, null)}
        onOpenCrumb={(crumb) =>
          projectId && navigateToVirtualPath(projectId, crumb.location.realFolderId, crumb.location.virtualPath)
        }
      />
    ) : mode === "skills" && skillsSelected ? (
      <SkillsPanelTitle skillName={skillsSelected.name} onBack={() => setSkillsSelected(null)} />
    ) : undefined;
  const previewDisabled = activePreviewPath === null && !legacyArtifact;
  // Left cluster sitting next to the "Preview" title: adaptives → version → slide.
  const previewLeftCluster = (
    <div className="flex items-center gap-1.5">
      <PreviewViewportToggle disabled={previewDisabled} />
      {isHtmlPreview && !isPresentationPreview && (
        <SessionVersionPicker
          projectId={projectId}
          filePath={previewFilePath}
          activeVersion={versionSource?.versionNumber ?? null}
          onSelectVersion={setVersionSource}
          refreshKey={projectFilesRefreshVersion}
        />
      )}
      {previewNavigation && <PreviewPageSwitcher navigation={previewNavigation} onSelect={openPreviewPath} />}
    </div>
  );
  // Same control used in the preview toolbar and the fullscreen overlay header;
  // rendered as two instances (only one is mounted at a time).
  const renderPreviewShare = () => (
    <PreviewSharePopover
      project={project ?? null}
      teamName={authUser?.teamName ?? null}
      teamMembers={workspace.teamMembers}
      busy={workspace.collaborationBusy}
      sessionId={previewSessionId}
      filePath={activePreviewPath}
      shareUrl={previewShareUrl}
      onOpen={requestProjectDetails}
      onChangeVisibility={workspace.handleChangeVisibility}
      onChangeDefaultAccess={workspace.handleChangeDefaultAccess}
      onAddCollaborator={workspace.handleAddCollaborator}
      onUpdateCollaborator={workspace.handleUpdateCollaborator}
      onDeleteCollaborator={workspace.handleDeleteCollaborator}
    />
  );
  // Read by the desktop toolbar and the phone's overlay header alike.
  const previewExportProps: PreviewExportActionsProps = {
    sessionId: previewSessionId,
    navigation: previewNavigation,
    activeBundleRoot: artifactSelection.activeBundleRoot ?? "",
    shownPath: activePreviewPath,
    downloads: activeBundleDownloads,
    latestFileWriteSeq,
    runSettledSeq,
    fallbackFilename: `${taskTitle || "presentation"}.pptx`,
    generating: displayState.isBusy,
    reorderSaving: slideReorder.saving,
    viewingHistory,
    viewingArchivedSession,
    onAccessLoss: handleTaskConversationAccessLoss,
  };
  const panelTab = usePanelTabExpansion({
    mode,
    tabStripAvailable: routing.inPane && !mobileViewport && !embedded,
    taskTitle,
    canLeaveVideoMode,
  });
  // Comments and edits are worked from the chat column: a view tab keeps them only while its chat shows elsewhere.
  const viewWithoutChat = panelTab.fullView && !routing.chatOnScreen;
  useEffect(() => {
    if (!viewWithoutChat) return;
    if (isCommentMode) setCommentMode(false, taskId);
    if (isEditMode) setEditMode(false);
  }, [isCommentMode, isEditMode, setCommentMode, setEditMode, taskId, viewWithoutChat]);
  const previewAnnotations = agentV2PreviewAnnotations({
    taskId,
    activePreviewPath,
    companionPreviewPath: routing.companion?.mode === "preview" ? routing.companion.filePath : null,
    isCommentMode,
    isEditMode,
    readOnly: viewingHistory || viewingArchivedSession,
    ownsEditSession,
    artifactVersion,
    canSendToChat: canEditChat,
  });
  const previewPanelActions = (
    <PreviewPanelActions
      {...panelTab.previewActionProps}
      agentBusy={displayState.isBusy}
      editOwnerId={editOwnerId}
      isHtmlPreview={isHtmlPreview}
      commentable={previewAnnotations.commentable}
      canAnnotate={!viewWithoutChat}
      taskId={taskId}
      artifactVersion={artifactVersion}
      activePreviewPath={activePreviewPath}
      projectId={projectId}
      exportProps={previewExportProps}
      onPublish={() => setPublishDialogOpen(true)}
      shareControl={renderPreviewShare()}
      fullscreenTriggerRef={fullscreenTriggerRef}
      fullscreenDisabled={previewDisabled}
      // In a tab workspace fullscreen is a tab of its own; a view that already is one has nothing to expand to.
      onOpenFullscreen={standaloneView ? null : (openFullscreenTab ?? (() => setFullscreen(true)))}
    />
  );
  // A phone opens Preview straight into the fullscreen overlay, so the split
  // copy behind it would be a second live document nobody can see.
  const showSplitPreview = mode === "preview" && !(mobileViewport && (isFullscreen || publishLeftFullscreen));
  const deckActions = phoneDeck.isPhoneDeck ? (
    <MobileDeckActions
      exportProps={previewExportProps}
      taskId={taskId}
      artifactVersion={artifactVersion}
      projectId={projectId}
      shareUrl={previewShareUrl}
      shareTitle={taskTitle}
      onPublish={() => {
        // The publish dialog sits on the shared dialog layer, which is BELOW
        // this preview overlay. Leaving fullscreen first is what makes Publish
        // reachable from a phone at all, without moving a z-index every dialog
        // in the app depends on.
        setFullscreen(false);
        setPublishLeftFullscreen(true);
        setPublishDialogOpen(true);
      }}
    />
  ) : null;
  // The desktop rail and the phone's row read one set of props.
  const viewNavProps = {
    activeTab: isSplitOpen ? mode : null,
    onSelectTab: handleModeChange,
    onHideSplit: handleHideSplit,
    onNewChat: handleNewChat,
    ...(projectId ? { onViewProjectChats: openProjectChats } : {}),
    ...viewVisibility,
  };
  const chatHeaderActions = (
    <ChatHeaderActions
      activityOpen={activityOpen}
      onActivityOpenChange={setActivityOpen}
      projectId={projectId}
      taskId={taskId}
      checkpoints={chatCheckpoints}
      activeCheckpointId={activeCheckpointId}
      onSelectCheckpoint={handleCheckpointSelect}
      onSearchChat={chatSearch.openSearch}
      loadedCount={taskConversation?.items.length ?? 0}
      hasMore={Boolean(taskConversation?.hasMore)}
      pageLoading={Boolean(taskConversation?.pageLoading)}
      onLoadEarlier={() => void handleLoadEarlierConversation()}
      activity={workspace.activity}
      sharing={
        project
          ? {
              taskNotification,
              project,
              teamName: authUser?.teamName ?? null,
              shareUrl: chatShareUrl,
              workspace,
              onCopyLink: handleCopyChatLink,
              onOpen: requestProjectDetails,
            }
          : null
      }
      mobile={mobileViewport}
      goToInMenu={mobileViewport || routing.viewsInHeader}
      onOpenApps={() => void handleOpenApps()}
      onNewChat={() => void handleNewChat()}
      {...(projectId ? { onViewProjectChats: openProjectChats } : {})}
      {...(mobileViewport
        ? { views: mobileChatViewItems(viewNavProps) }
        : routing.viewsInHeader
          ? // The menu lists every view, Preview too: the header names Preview and the menu repeats it.
            { views: chatViewMenuItems(chatViews, toggleView) }
          : {})}
      {...(projectId && viewVisibility.showSettings ? { onPublish: () => void handleOpenPublishing() } : {})}
      {...rename.menuRenameProps}
      {...(embedded
        ? {
            onClose: async () => {
              if (await canLeaveVideoMode()) navigate("/recents", { viewTransition: true });
            },
          }
        : {})}
    />
  );

  // While the brief holds the task's first message the composer answers it (#4468).
  const briefAnswersComposer = briefTakesComposer(briefPlanner.plan);
  const agentComposerPlaceholder = briefComposerPlaceholder(briefPlanner.plan, Boolean(assignedView));

  // While the planner asks, its question card stands in for the composer (#4710).
  const agentPromptBar = (
    <PlannerComposerSlot controller={briefPlanner} taskId={taskId}>
      <AgentPromptBar
        taskId={taskId}
        {...(agentComposerPlaceholder ? { placeholder: agentComposerPlaceholder } : {})}
        projectId={projectId}
        provider={modelToProvider(model)}
        model={model}
        favoriteModel={favoriteModel}
        imageModel={imageModel}
        videoModel={videoModel}
        onModelChange={onModelChange}
        onFavoriteModelChange={onFavoriteModelChange}
        reasoning={reasoning}
        onReasoningChange={onReasoningChange}
        onLocateComment={handleLocateComment}
        onSent={assignedView ? handleAssignedAgentSent : handleSent}
        {...(briefAnswersComposer ? { onAnswerPrompt: briefPlanner.answerFromComposer } : {})}
        onTurnSubmissionStateChange={composerRunning.onSubmissionStateChange}
        onAccessLoss={handleTaskConversationAccessLoss}
        disabled={promptExecutionDisabled}
        running={displayState.isAgentTurnBusy}
        stopping={interrupting}
        contextStats={contextStats}
        loadedSkills={loadedSkills}
        sessionSpendUsd={sessionSpendUsd}
        compacting={compacting}
        imageAttachmentSeed={imageAttachmentSeed}
        artifactContext={promptArtifactContext}
        videoContext={promptVideoContext}
        prepareVideoContext={prepareVideoContext}
        {...(sessionId ? { onStop: () => void interrupt() } : {})}
        {...(sessionId && compactionState.canCompact ? { onCompact: runCompactionAction } : {})}
      />
    </PlannerComposerSlot>
  );
  // A phone's chat bar floats over the transcript and hides as you read down.
  const phoneChatBar = mobileViewport && !embedded && !isCommentMode && !isEditMode;
  // A result card's Open preview: select its file, then go straight to the full-screen preview.
  const openFullscreenForPath = useCallback(
    (path: string, sourceSessionId: string) => {
      // A desktop tab workspace opens the preview as a full-window tab; elsewhere the page's own overlay takes over.
      if (routing.openViewFullscreen({ mode: "preview", filePath: path }, { sessionId: sourceSessionId })) return;
      handleChatFileClick(path, { sourceSessionId, waitForReady: true });
      setFullscreen(true);
    },
    [handleChatFileClick, routing, setFullscreen],
  );
  const chatColumnBody = (
    <ChatViewLinkContext.Provider value={routing.openViewLink}>
      <WorkspaceImagePublicationReadyProvider signal={projectFileReadySignal} turn={imagePublicationTurn}>
        {/* Clip, not hidden: a hidden pane is still a scroll container, so the
        browser scrolls it to reveal the caret and the reader has no way back. */}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
          {isCommentMode ? (
            <ChatCommentModeHeader
              filter={commentFilter}
              onFilterChange={setCommentFilter}
              actions={chatHeaderActions}
              onClose={() => setCommentMode(false)}
            />
          ) : isEditMode ? (
            <ChatEditModeHeader
              canUndo={canUndo}
              canRedo={canRedo}
              onUndo={() => editUndo()}
              onRedo={() => editRedo()}
              onClose={() => setEditMode(false)}
            />
          ) : phoneChatBar ? (
            <MobileChatHeaderBar scrollRef={chatScrollRef}>
              <MobileSurfaceHeader
                title={taskTitle}
                canEdit={rename.canRenameTitle}
                onRename={renameChat}
                onBack={popChat}
                status={<AgentChatStatus compact status={headerStatusProps} />}
                actions={chatHeaderActions}
                renameRequest={rename.renameRequest}
                actionsStyle="plain"
              />
              {assignedView ? <AssignedTaskHeader view={assignedView} compact /> : null}
              <TaskPushPrompt running={composerRunning.visible} controller={taskNotification} />
            </MobileChatHeaderBar>
          ) : (
            <AgentConversationHeader
              embedded={embedded}
              taskId={taskId}
              shownTitle={shownTaskTitle}
              title={taskTitle}
              canEdit={canEdit}
              onRename={renameChat}
              renameRequest={rename.renameRequest}
              project={projectCrumb}
              status={{ ...headerStatusProps, stats: runStats }}
              actions={chatHeaderActions}
              launcher={
                routing.viewsInHeader ? (
                  <ChatViewLauncher
                    views={chatViews}
                    activeMode={routing.companion?.mode ?? null}
                    onToggle={toggleView}
                    shortcutsTabId={shortcutsTabId}
                  />
                ) : null
              }
            />
          )}
          {!phoneChatBar && !isCommentMode && !isEditMode && assignedView ? (
            <AssignedTaskHeader view={assignedView} />
          ) : null}
          {isCommentMode && (
            // Comment mode mounts the thread list on top; it owns its own
            // bulk-action footer, so the chat prompt bar stays hidden below.
            <CommentsPanel
              taskId={taskId}
              viewport={viewport}
              targetPath={previewAnnotations.panelTargetPath}
              artifactVersion={artifactVersion}
              canSendToChat={canEditChat}
            />
          )}
          {/* Edit mode replaces the chat with the visual-editor toolbar; the hidden
          chat below keeps the composer out, blocking generations like comment mode. */}
          {isEditMode && <EditToolbar sessionId={sessionId} />}
          {/* Chat stays mounted across the comment/edit toggles so scrollTop is
          preserved; those modes only hide it via CSS. */}
          <div
            className={cn(
              "flex min-h-0 flex-1 flex-col",
              CHAT_COMPOSER_PANE_CLASS,
              (isCommentMode || isEditMode) && "hidden",
            )}
          >
            <PeopleChatProvider value={assignedView !== null}>
              <ChatConversationPanel
                viewMode="studio"
                chatScrollRef={chatScrollRef}
                chatContentRef={chatContentRef}
                // A people chat is short and has no prompts to jump between; the rail would be noise.
                checkpoints={assignedView ? NO_CHECKPOINTS : chatCheckpoints}
                activeCheckpointId={activeCheckpointId}
                onSelectCheckpoint={handleCheckpointSelect}
                onScroll={updateChatFollowState}
                onInteraction={releaseExplicitCheckpointSelection}
                recoveryFailure={resumeFailure}
                settlementNotices={settlementNotices}
                trialStartedNotice={trialStarted}
                search={chatSearch}
                planningTranscript={<PlannerThread controller={briefPlanner} model={model} currentUser={currentUser} />}
                planningHoldsStart={briefHoldsTurn(briefPlanner.plan)}
                transcriptFooter={<BringTalentCard controller={bringTalent} />}
                planningPreface={
                  briefPlanner.straightDecision ? (
                    <StraightToBuildNote decision={briefPlanner.straightDecision} />
                  ) : null
                }
                timelineProps={{
                  state: visibleTaskConversation,
                  currentUser,
                  fallbackModel: model,
                  activeSessionStatus: displayState.status,
                  canEditTask: canEditChat,
                  onFileClick: handleChatFileClick,
                  pendingFileOpen: chatLinkOpenState,
                  onFolderClick: handleChatFilesTargetClick,
                  workspaceTargetKind,
                  onImageAnnotated: handleImageAnnotated,
                  taskId,
                  onLoadEarlier: handleLoadEarlierConversation,
                  onRetry: handleRetryConversation,
                  hasVisibleSessionReplay: hasActiveWorkPreview && envelopes.length > 0,
                  onResetMessage: handleResetConversationMessage,
                  onAccessLoss: handleTaskConversationAccessLoss,
                  rowScrollerRef: chatHistoryRowsRef,
                }}
                activeChatProps={{
                  projectComputerStarting,
                  displayState,
                  currentUser,
                  fallbackModel: model,
                  canEditTask: canEditChat,
                  workPreviews,
                  openQuestion,
                  onFileClick: handleChatFileClick,
                  pendingFileOpen: chatLinkOpenState,
                  onFolderClick: handleChatFilesTargetClick,
                  workspaceTargetKind,
                  onImageAnnotated: handleImageAnnotated,
                  onLocateComment: handleLocateComment,
                  loading: chatHistoryLoading,
                  announcementReplayActive: sessionId !== null && !isReplayComplete,
                  compacting,
                  taskId,
                  onOpenCommentSet: handleOpenCommentSet,
                  activeOverlaysOnly: !hasActiveWorkPreview,
                  durableEnvelopeIds: durableConversationEnvelopeIds,
                  onAccessLoss: handleTaskConversationAccessLoss,
                  onResetMessage: handleResetConversationMessage,
                  ...(canEditChat ? { onRetrySent: handleSent } : {}),
                }}
                showActiveChat={!taskConversation?.accessDenied}
                followsTail={chatTailFollow.followsTail}
                pendingSemanticUpdates={chatTailFollow.pendingSemanticUpdates}
                onBackToLive={chatTailFollow.backToLive}
                pushPromptRunning={composerRunning.visible}
                taskNotification={taskNotification}
                // A phone shows it in the chat bar (and not at all in comment or edit mode).
                pushPromptInHeader={mobileViewport && !embedded}
              />
            </PeopleChatProvider>

            <ChatRunningStatus {...composerRunning} />

            <ChatComposerFooter mobile={mobileViewport} showPreviewNotice={shouldShowContextWindowStats(contextStats)}>
              <AgentBillingNotice hold={billingHold} trialDailyUsed={trialUsedUp} taskId={taskId} />
              <BringTalentBar controller={bringTalent} />
              {trialModelNote ? (
                <p role="status" className="px-1 pb-1.5 text-xs text-muted-foreground">
                  {trialModelNote}
                </p>
              ) : null}
              {displayState.isSettled && !billingHold.held && hasAgentTurn && (
                <AgentRunStatsButton
                  stats={runStats}
                  provider={modelToProvider(model)}
                  model={model}
                  reasoningEffort={reasoning}
                />
              )}
              {chatEditAccess === "viewer" && <ViewerComposerNotice />}
              {composerChoice === "waiting" ? (
                <Skeleton aria-busy="true" aria-label="Loading composer" className="h-24 w-full rounded-xl" />
              ) : assignedView ? (
                <TaskChatComposer
                  chatV1={composerChoice === "chat"}
                  view={assignedView}
                  taskId={taskId}
                  projectId={projectId}
                  project={project}
                  onModelChange={onModelChange}
                  mobile={mobileViewport}
                  disabled={!canEditChat || conversationExecutionDisabled}
                  running={displayState.isAgentTurnBusy}
                  stopping={interrupting}
                  {...(sessionId ? { onStop: () => void interrupt() } : {})}
                  onSendMessage={sendNote}
                  agentComposer={agentPromptBar}
                />
              ) : (
                agentPromptBar
              )}
            </ChatComposerFooter>
          </div>
        </main>
      </WorkspaceImagePublicationReadyProvider>
    </ChatViewLinkContext.Provider>
  );
  const chatColumn = (
    <ResultCardActionsProvider publishPath={resultPublish.publishPath} openFullscreen={openFullscreenForPath}>
      {chatColumnBody}
    </ResultCardActionsProvider>
  );

  const rightPanel = isSplitOpen ? (
    <>
      <RightPanelToolbar
        title={panelTitle}
        {...(mode === "video" ? { mobileTitle: "Video Studio" } : {})}
        onBack={mobilePanelBack.onBack}
        backRef={mobilePanelBack.backRef}
        {...(panelTitleNode ? { titleNode: panelTitleNode } : {})}
        {...(mode === "preview" ? { afterTitle: previewLeftCluster } : {})}
        actions={mode === "preview" ? previewPanelActions : undefined}
        {...(viewTabClose ? {} : panelTab.toolbarProps)}
        onHide={viewTabClose ?? handleHideSplit}
        {...(innerViewTabs ? { inInnerTabs: true } : {})}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {mode === "chats" && <ProjectChatsPanel {...projectChatsPanelProps} activeTaskId={taskId} />}
        {mode === "files" &&
          (projectId ? (
            <FilesWorkspace
              view={filesView}
              onViewChange={setFilesView}
              workspaceModelEnabled={project?.workspaceModelEnabled === true}
              footer={
                <FilesStatusBar
                  files={workspace.files}
                  folders={workspace.folders}
                  catalogReady={workspace.catalogReady}
                  canUpload={canEdit && project?.workspaceModelEnabled !== true}
                />
              }
              uploadManager={workspace.fileUploadManager}
              computerStarting={projectComputerStarting}
              grid={
                <ProjectCanvas
                  projectId={projectId}
                  canEdit={canEdit && fileMutationsReady && project?.workspaceModelEnabled !== true}
                  fileCatalog={{
                    files: workspace.files,
                    ready: workspace.catalogReady,
                    error: workspace.filesError ?? workspace.foldersError,
                    onRetry: () => void workspace.refreshCatalog(),
                  }}
                  onFilesChanged={workspace.refreshFiles}
                  onUploadFiles={workspace.handleUploadFiles}
                  onOpenTask={(openTaskId) => navigate(`/tasks/${openTaskId}`)}
                  {...(mobileViewport || !videoStudioEnabled
                    ? {}
                    : { onOpenTimeline: () => handleModeChange("video") })}
                  onOpenFullPreview={(openTaskId, openSessionId, filePath) => {
                    // Same chat and the session the panel is already scoped to:
                    // this is Files -> Preview inside one page, so it takes the
                    // panel writer like every other such transition. A file from
                    // another chat or another session still travels by route,
                    // because the session param is what resolves it.
                    if (openTaskId === taskId && openSessionId === sessionId) {
                      openPreviewPath(filePath);
                      return;
                    }
                    const params = buildAgentV2RouteSearchParams(new URLSearchParams(), {
                      mode: "preview",
                      filePath,
                    });
                    params.set(AGENT_V2_SESSION_PARAM, openSessionId);
                    navigate(`/tasks/${encodeURIComponent(openTaskId)}?${params.toString()}`);
                  }}
                />
              }
              list={
                <ProjectFilesPanel
                  projectId={projectId}
                  workspace={workspace}
                  canEdit={canEdit}
                  workspaceModelEnabled={project?.workspaceModelEnabled === true}
                  onNavigationIntent={cancelPendingFolderOpen}
                  {...(mobileViewport || !videoStudioEnabled
                    ? {}
                    : { onOpenTimeline: () => handleModeChange("video") })}
                />
              }
              {...(canEdit && fileMutationsReady && project?.workspaceModelEnabled !== true
                ? {
                    listActions: {
                      newFolder: (parentFolderId) => void workspace.handleAddFolder(parentFolderId),
                      addFile: (parentFolderId) => workspace.handleAddFile(parentFolderId),
                    },
                  }
                : {})}
            />
          ) : (
            <div className="min-h-0 flex-1 overflow-hidden">
              <AgentModeEmpty title="No project files" hint="This chat isn't attached to a project." />
            </div>
          ))}

        {mode === "settings" &&
          (projectId ? (
            <div className="min-h-0 flex-1 overflow-hidden pt-4 not-phone:pt-10">
              <LazyProjectSettingsContent projectId={projectId} />
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-hidden">
              <AgentModeEmpty title="No project settings" hint="This chat isn't attached to a project." />
            </div>
          ))}

        {showSplitPreview && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 overflow-hidden">
              <ScaledArtifactPreview
                sessionId={previewSessionId}
                legacyArtifact={legacyArtifact}
                selectedPath={activePreviewPath}
                fallbackPath={artifactSelection.preferredPreviewPath}
                iframeRef={previewIframeRef}
                onPreviewPathChange={handlePreviewPathChange}
                relayArrowKeys={previewNavigation !== null}
                viewport={viewport}
                html={isHtmlPreview}
                versionSource={versionSource}
                preparedDocumentCache={preparedPreviewDocumentCache}
                markdownCanEdit={canEditSessionMarkdown}
                onMarkdownSaved={reconcileProjectFiles}
                markdownAccessScopeKey={authorizedTaskScopeKey}
                onMarkdownAccessLoss={handleTaskConversationAccessLoss}
                onOpenLink={openPreviewLink}
                slideArtboard={isHtmlPreview ? slideArtboard : null}
                slideFramed
                comment={previewAnnotations.comment}
                edit={previewAnnotations.edit}
              />
            </div>
            {isHtmlPreview && showSlideFilmstrip && previewNavigation && slideArtboard && (
              <SlideFilmstrip
                sessionId={previewSessionId}
                entries={previewNavigation.entries}
                currentPath={previewNavigation.currentPath}
                artboard={slideArtboard}
                onSelect={openPreviewPath}
                onReorder={slideReorder.reorder}
                reorderable={slideReorder.canReorder}
                reorderSaving={slideReorder.saving}
                preparedDocumentCache={preparedPreviewDocumentCache}
              />
            )}
          </div>
        )}
        <AppRuntimeRoutePanel
          mode={mode}
          enabled={showAppPanel}
          hasExistingRuntime={existingAppRuntime}
          sessionId={sessionId}
          onStatusChange={appRuntimeRouteAccess.observeStatus}
          onStatusUnavailable={appRuntimeRouteAccess.revokeAccess}
          sessionSandboxComputeSpendUsd={sessionSandboxComputeSpendUsd}
        />
        <FirstAnswerInviteCard busy={baseDisplayState.isAgentTurnBusy} />
        {mode === "video" && (
          <LazyAgentVideoRouteView
            canonicalProjectId={projectId}
            canLeaveCanonicalRef={canLeaveCanonicalRef}
            agentDisplayStatus={baseDisplayState.status}
            taskId={taskId}
            projectId={projectId}
            routeState={routeState}
            updateRouteState={updateRouteState}
          />
        )}

        {mode === "skills" && (
          <ChatSkillsPanel
            taskId={taskId}
            taskName={shownTaskTitle}
            projectId={projectId}
            fromPath={location.pathname}
            selected={skillsSelected}
            onSelect={setSkillsSelected}
          />
        )}

        <AgentServerView mode={mode} projectId={projectId} projectName={project?.name} hasServer={hasServer} />
      </div>
    </>
  ) : null;

  // The page's focus-dependent effects, in every branch below: hooks that ran
  // unconditionally before they moved into these leaves keep doing so.
  const focusEffects = (
    <>
      <FocusedChatClaim taskId={taskId} setActiveTaskId={setActiveTaskId} />
      <PreviewArrowKeys
        enabled={mode === "preview" && Boolean(previewNavigation)}
        hasPrevious={Boolean(previewNavigation?.previousPath)}
        hasNext={Boolean(previewNavigation?.nextPath)}
        navigatePreview={navigatePreview}
        previewIframeRef={previewIframeRef}
        fullscreenPreviewIframeRef={fullscreenPreviewIframeRef}
      />
    </>
  );

  // Render the not-found view instead of the chat surface once the task is
  // confirmed absent (§7 root cause over symptoms — the old behavior showed
  // an indefinite loading state for a real 404, which is what let the
  // production refetch loop go unnoticed for 40+ minutes). All hooks above
  // must keep running unconditionally regardless of this branch.
  if (taskConfirmedNotFound) {
    return (
      <>
        {focusEffects}
        <AgentTaskNotFound embedded={embedded} />
      </>
    );
  }

  if (embedded) {
    return (
      <>
        {focusEffects}
        <div className="style-mira flex min-h-0 w-full flex-1 bg-background text-foreground">{chatColumn}</div>
      </>
    );
  }

  return (
    <div
      ref={chatShellRef}
      // `h-app-screen` sizes the standalone route; `min-h-0 flex-1` lets the same
      // root fill only the space left under the studio shell's fixed header row —
      // without it the page is a full viewport tall, starts below that header,
      // and clips the composer's bottom edge off-screen.
      className="style-mira flex h-app-screen min-h-0 flex-1 px-[var(--app-inset-left)] pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] pb-[var(--app-inset-bottom)] bg-background text-foreground not-phone:max-lg:pl-[max(3rem,var(--app-inset-left))]"
    >
      {focusEffects}
      <DesktopReasoningWorkspace
        enabled={!mobileViewport && !isSplitOpen && !isCommentMode && !isEditMode}
        activePreviewId={workPreviews.find((preview) => preview.live)?.id ?? null}
        runningLabel={composerRunning.label}
      >
        <SplitView
          open={isSplitOpen}
          rightOnly={panelTab.fullView}
          storageKey={STORAGE_KEYS.chatSplitPanelFraction}
          defaultLeftPx={440}
          exclusiveBelowPx={TASK_EXCLUSIVE_PANEL_WIDTH_PX}
          exclusiveAriaLabel={`${panelTitle} panel`}
          exclusiveOnBack={applyHideSplit}
          exclusiveCanLeave={canLeaveVideoMode}
          left={chatBehindFullView ? null : chatColumn}
          right={rightPanel}
        />
      </DesktopReasoningWorkspace>
      {shouldShowViewToolbar({ hoisting: routing.viewsInHeader, fullView: panelTab.fullView }) && (
        <AgentViewToolbar {...viewNavProps} onOpenApps={() => void handleOpenApps()} />
      )}
      {isFullscreen && (
        <PreviewFullscreenOverlay
          title={shownTaskTitle}
          taskId={taskId}
          sessionId={previewSessionId}
          legacyArtifact={legacyArtifact}
          selectedPath={activePreviewPath}
          fallbackPath={artifactSelection.preferredPreviewPath}
          iframeRef={fullscreenPreviewIframeRef}
          triggerRef={fullscreenTriggerRef}
          navigation={previewNavigation}
          slideArtboard={phoneDeck.slideArtboard}
          isHtmlPreview={isHtmlPreview}
          commentable={previewAnnotations.commentable}
          deckEntries={phoneDeck.deckEntries}
          {...(deckActions ? { deckActions } : {})}
          showVersionHistory={!isPresentationPreview}
          relayArrowKeys={previewNavigation !== null}
          shareControl={renderPreviewShare()}
          artifactVersion={artifactVersion}
          canSendCommentsToChat={canEditChat}
          onSelectPreviewPath={openPreviewPath}
          projectId={projectId}
          previewFilePath={previewFilePath}
          versionSource={versionSource}
          onSelectVersion={setVersionSource}
          versionsRefreshKey={projectFilesRefreshVersion}
          preparedDocumentCache={preparedPreviewDocumentCache}
          markdownCanEdit={canEditSessionMarkdown}
          onMarkdownSaved={reconcileProjectFiles}
          markdownAccessScopeKey={authorizedTaskScopeKey}
          onMarkdownAccessLoss={handleTaskConversationAccessLoss}
          onOpenLink={openPreviewLink}
          onClose={mobilePanelBack.onCloseFullscreen}
        />
      )}
      <ProjectSitePublishDialog
        open={publishDialogOpen}
        projectId={projectId}
        defaultFilePath={resultPublish.filePath ?? activePreviewPath}
        onOpenChange={(open) => {
          setPublishDialogOpen(open);
          if (!open) resultPublish.clear();
          // The deck header's Publish left fullscreen to clear the dialog layer; put it back.
          if (open || !publishLeftFullscreen) return;
          setPublishLeftFullscreen(false);
          setFullscreen(true);
        }}
      />
    </div>
  );
}
