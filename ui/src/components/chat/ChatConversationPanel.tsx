import { ArrowDown } from "lucide-react";
import { type ComponentProps, type ReactElement, type ReactNode, type RefObject, type UIEvent, useMemo } from "react";
import { useChatTarget } from "@/components/recents/use-chat-target";
import { TaskStartSlot } from "@/components/task-header/TaskStartSlot";
import type { TurnSettlementNotice } from "../../api/task-conversation";
import {
  CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE,
  useConversationKeyboardRoom,
} from "../../hooks/use-conversation-field-keyboard";
import type { TaskNotificationFollowingController } from "../../hooks/use-task-notification-following";
import type { TrialStartedNotice } from "../../lib/billing/trial-chat-states";
import { isBusyStatus } from "../../pages/use-stuck-session-fallback";
import { TaskPushPrompt } from "../push/TaskPushPrompt";
import { ImageGalleryProvider } from "../shared/image-gallery";
import { Button, useIsMobile } from "../ui";
import { cn } from "../ui/cn";
import { AgentChatView } from "./AgentChatView";
import { AgentSessionRecoveryAlert } from "./AgentSessionRecoveryAlert";
import { ChatCheckpointRail } from "./ChatCheckpointNavigator";
import { ChatSearchBar } from "./ChatSearchBar";
import { NativeSessionView } from "./NativeSessionView";
import { SettlementNoticeProvider } from "./settlement-notice-context";
import { lastDrawnConversationCreatedAt, TaskConversationTimeline } from "./TaskConversationTimeline";
import { TrialStartedNoticeProvider } from "./trial-started-notice-context";
import { useChatReadyTiming } from "./use-chat-ready-timing";
import type { ChatSearchController } from "./use-chat-search";

type CheckpointRailProps = ComponentProps<typeof ChatCheckpointRail>;
/** The panel owns the scroller, so it hands the timeline its ref itself. */
type TimelineProps = Omit<ComponentProps<typeof TaskConversationTimeline>, "scrollerRef" | "followsTail">;
type ActiveChatProps = ComponentProps<typeof AgentChatView>;

interface ChatConversationPanelProps {
  /**
   * "native" swaps the whole transcript subtree for the CLI-style session view.
   * Nothing passes it today: the header toggle is hidden until the view works
   * again on both phone and desktop.
   */
  viewMode: "studio" | "native";
  chatScrollRef: RefObject<HTMLDivElement | null>;
  chatContentRef: RefObject<HTMLDivElement | null>;
  checkpoints: CheckpointRailProps["checkpoints"];
  activeCheckpointId: CheckpointRailProps["activeCheckpointId"];
  onSelectCheckpoint: CheckpointRailProps["onSelect"];
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  onInteraction: () => void;
  recoveryFailure: ComponentProps<typeof AgentSessionRecoveryAlert>["failure"];
  timelineProps: TimelineProps;
  activeChatProps: ActiveChatProps;
  showActiveChat: boolean;
  followsTail: boolean;
  pendingSemanticUpdates: number;
  onBackToLive: () => void;
  pushPromptRunning: boolean;
  taskNotification: TaskNotificationFollowingController;
  /** A phone's floating chat bar shows the notification prompt itself, so it is not covered. */
  pushPromptInHeader: boolean;
  /** Keyed by the reply each notice is bound to; empty for an ordinary chat. */
  settlementNotices: ReadonlyMap<string, TurnSettlementNotice>;
  /** The free trial's "started" note, under this task's first message; null almost always. */
  trialStartedNotice: TrialStartedNotice | null;
  /** The chat's find bar, drawn over the transcript while it is open. */
  search: ChatSearchController;
  /** The brief's questions and answers while it holds the task's first message (#4468); null otherwise. */
  planningTranscript?: ReactNode;
  /** Above the conversation: how the planner sent a complete request straight to build (#4710). */
  planningPreface?: ReactNode;
  /** The planner holds the task's first turn: "Start chat" would bypass it, so it is not offered. */
  planningHoldsStart?: boolean;
  /** After the conversation, scrolling with it: the Bring a Talent card (#4912). */
  transcriptFooter?: ReactNode;
}

/**
 * The scrollable conversation surface stays independent from the chat page's
 * route, preview, and panel concerns. It owns only transcript presentation and
 * its reading-position affordance.
 */
export function ChatConversationPanel({
  viewMode,
  chatScrollRef,
  chatContentRef,
  checkpoints,
  activeCheckpointId,
  onSelectCheckpoint,
  onScroll,
  onInteraction,
  recoveryFailure,
  timelineProps,
  activeChatProps,
  showActiveChat,
  followsTail,
  pendingSemanticUpdates,
  onBackToLive,
  pushPromptRunning,
  taskNotification,
  pushPromptInHeader,
  settlementNotices,
  trialStartedNotice,
  search,
  planningTranscript = null,
  planningPreface = null,
  planningHoldsStart = false,
  transcriptFooter = null,
}: ChatConversationPanelProps): ReactElement {
  const historyItems = timelineProps.state?.items;
  // A stable readiness key: the deep-link effect re-runs only when the rendered rows can have changed.
  const chatTargetReady = useMemo(() => [historyItems, activeChatProps], [historyItems, activeChatProps]);
  useChatTarget(chatTargetReady);
  useChatReadyTiming(
    timelineProps.taskId,
    timelineProps.state,
    isBusyStatus(timelineProps.activeSessionStatus),
    chatScrollRef,
  );
  // The live list continues the history's days from the last row the history actually draws.
  const lastDrawnCreatedAt = useMemo(() => lastDrawnConversationCreatedAt(historyItems ?? []), [historyItems]);
  // A Safari tab's keyboard covers the transcript without shrinking it, so while
  // a field in here owns the keyboard the covered strip becomes scroll room.
  useConversationKeyboardRoom(useIsMobile(), chatScrollRef);
  return (
    <>
      {pushPromptInHeader ? null : <TaskPushPrompt running={pushPromptRunning} controller={taskNotification} />}
      <div className="relative min-h-0 flex-1">
        {search.open ? <ChatSearchBar search={search} /> : null}
        <section
          ref={chatScrollRef}
          aria-label="Chat conversation"
          // Session Replay records this as one box: see the replay block note in lib/sentry.ts.
          data-sentry-block=""
          {...{ [CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE]: "" }}
          className="h-full overflow-auto"
          onScroll={onScroll}
          onKeyDown={onInteraction}
          onPointerDown={onInteraction}
          onTouchStart={onInteraction}
          onWheel={onInteraction}
        >
          {/* The rail's ticks are a cursor's map — hover names each prompt. Under a
              finger they are 24px slivers, so a touch screen reaches the same list
              from History instead and the column keeps the rail's width. */}
          {checkpoints.length >= 2 ? (
            <div className="pointer-events-none sticky top-16 z-20 mx-auto h-0 w-full pr-1 phone:hidden pointer-coarse:hidden not-phone:max-w-3xl">
              <ChatCheckpointRail
                checkpoints={checkpoints}
                activeCheckpointId={activeCheckpointId}
                onSelect={onSelectCheckpoint}
              />
            </div>
          ) : null}
          <div
            ref={chatContentRef}
            className={cn(
              // An upright iPad hands the chat the whole screen: a 42rem measure keeps its lines readable.
              // A wide phone keeps the composer's and tab bar's column (36rem upright on an
              // iPhone Duo, 42rem on a Pro Max held sideways) instead of running edge to edge.
              "mx-auto w-full not-phone:max-w-3xl tablet-compact:max-w-2xl phone-wide:max-w-xl phone-landscape-wide:max-w-2xl",
              checkpoints.length >= 2 && "not-phone:pr-10 not-phone:pointer-coarse:pr-0",
              viewMode === "native" && "h-full",
            )}
          >
            <AgentSessionRecoveryAlert failure={recoveryFailure} />
            {/*
              Both renderers of a reply sit inside this provider: the durable
              timeline, and the replay that hides part of it.
            */}
            <TaskStartSlot
              chatId={
                historyItems?.length === 0 &&
                timelineProps.state?.loadState === "ready" &&
                !pushPromptRunning &&
                !planningHoldsStart
                  ? timelineProps.taskId
                  : ""
              }
            >
              {viewMode === "native" ? (
                <NativeSessionView key="native" />
              ) : (
                <SettlementNoticeProvider key="studio" notices={settlementNotices}>
                  <TrialStartedNoticeProvider notice={trialStartedNotice}>
                    {/* One image viewer for the page: opening any image pages through every image in the chat. */}
                    <ImageGalleryProvider>
                      {planningPreface}
                      <TaskConversationTimeline
                        {...timelineProps}
                        scrollerRef={chatScrollRef}
                        followsTail={followsTail}
                      />
                      {showActiveChat ? (
                        <AgentChatView {...activeChatProps} previousCreatedAt={lastDrawnCreatedAt} />
                      ) : null}
                      {planningTranscript}
                      {transcriptFooter}
                    </ImageGalleryProvider>
                  </TrialStartedNoticeProvider>
                </SettlementNoticeProvider>
              )}
            </TaskStartSlot>
          </div>
        </section>
        {!followsTail ? (
          // An iPhone Duo's inner screen held sideways (951x669) is the only
          // touch screen this short in the tablet shell, and its hinge runs down
          // the middle: centered, the pill sits on the fold. There it moves to
          // the right half's edge. iPads are always taller than 700px.
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 flex justify-center px-3 tablet-compact-short:justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={
                pendingSemanticUpdates > 0
                  ? `Jump to latest, ${pendingSemanticUpdates} new ${pendingSemanticUpdates === 1 ? "update" : "updates"}`
                  : "Jump to latest"
              }
              className="pointer-events-auto h-11! rounded-full px-0 hover:bg-transparent motion-reduce:transition-none"
              onClick={onBackToLive}
            >
              <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-secondary px-3 shadow-sm transition-colors group-hover/button:bg-secondary/80">
                <ArrowDown className="size-4" aria-hidden="true" />
                <span>Jump to latest</span>
                {pendingSemanticUpdates > 0 ? (
                  <span
                    aria-hidden="true"
                    className="inline-flex min-w-5 items-center justify-center rounded-full bg-background px-1.5 text-xs leading-none tabular-nums text-muted-foreground"
                  >
                    {pendingSemanticUpdates}
                  </span>
                ) : null}
              </span>
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** People chats reuse the conversation panel's scroll boundary without agent runtime dependencies. */
export function PeopleConversationPanel(props: ComponentProps<"section">) {
  return <section aria-label="Chat conversation" className="min-h-0 flex-1 overflow-y-auto" {...props} />;
}
