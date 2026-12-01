import { Bell, CalendarClock, Clock, Globe, LayoutList, ListTodo, Plus, Puzzle, Search, Share, X } from "lucide-react";
import { type ComponentProps, type ReactElement, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChatCheckpointList } from "@/components/chat/ChatCheckpointNavigator";
import { ChatNotifyMenu } from "@/components/chat-notify/ChatNotifyMenu";
import { DuplicateIcon, PencilIcon } from "@/components/icons";
import { AgentTaskSharingPopover } from "@/components/project/AgentTaskSharingPopover";
import { ProjectActivityFeed } from "@/components/project/ProjectActivityFeed";
import { MobileActionDrawer } from "@/components/shell/nav-mobile/MobileActionDrawer";
import { ChatScheduledPanel } from "@/components/task/ChatScheduledPanel";
import { ChatMenu, type ChatMenuGroup, type ChatMenuItem } from "@/components/task/chat-menu";
import { MobileChatHistory } from "@/components/task/chat-nav-mobile/MobileChatHistory";
import { useChatArchiveItem } from "@/components/task/use-chat-archive-item";
import { TrackTaskDialog, useTrackTask } from "@/components/task-header/TrackTaskAction";
import { useTaskMenuItems } from "@/components/task-header/use-task-menu-items";
import {
  Button,
  Popover,
  PopoverAnchor,
  PopoverContent,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { useChatSchedules } from "@/hooks/use-chat-schedules";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { duplicateAndOpenChat } from "@/lib/duplicate-chat";
import { useAuthStore } from "@/stores/auth-store";
import { useTaskStore } from "@/stores/task-store";

type CheckpointListProps = ComponentProps<typeof ChatCheckpointList>;
type SharingProps = ComponentProps<typeof AgentTaskSharingPopover>;
type ActivityFeedProps = ComponentProps<typeof ProjectActivityFeed>;

export interface ChatHeaderActionsProps {
  /** A phone opens history and the menu as bottom drawers instead of anchored popovers. */
  mobile: boolean;
  activityOpen: boolean;
  onActivityOpenChange: (open: boolean) => void;
  projectId: string | null;
  taskId: string | null;
  checkpoints: CheckpointListProps["checkpoints"];
  activeCheckpointId: CheckpointListProps["activeCheckpointId"];
  onSelectCheckpoint: CheckpointListProps["onSelect"];
  loadedCount: number;
  hasMore: boolean;
  pageLoading: boolean;
  onLoadEarlier: () => void;
  activity: ActivityFeedProps["activity"];
  /** Sharing is offered only once the task's project has loaded. */
  sharing: Pick<
    SharingProps,
    "taskNotification" | "project" | "teamName" | "shareUrl" | "workspace" | "onCopyLink" | "onOpen"
  > | null;
  /** Set when the viewer may rename the chat from its menu. */
  onRenameChat?: () => void;
  /** Opens the find bar over the transcript: the phone's way in, beside ⌘F / Ctrl+F on a desktop. */
  onSearchChat: () => void;
  /**
   * The ways out of the chat. A desktop has them on its view rail; a phone, and a
   * desktop chat whose views are tabs (no rail), keep them in the menu.
   */
  goToInMenu?: boolean;
  onOpenApps: () => void;
  onNewChat: () => void;
  onViewProjectChats?: () => void;
  /**
   * The chat's panels (Files, Preview, …). A desktop has them on its view rail;
   * a phone, whose header is a single row, opens them from the menu, and so does
   * a touch screen, whose header can be too narrow for its launcher.
   */
  views?: ChatMenuItem[];
  /**
   * The menu's Publish row, which opens the project's Settings on its Publishing
   * tab. Null where the chat has no project or the viewer cannot open Settings.
   */
  onPublish?: (() => void) | null;
  /** Set when the chat is embedded and can be closed. */
  onClose?: () => void;
}

/**
 * The chat header's own controls. A desktop keeps the row quiet: Share (a glyph) and the chat's one
 * More menu, which holds everything else — Preview and Share again, Publish, the task's status,
 * History, notifications, the views. A phone's pushed-page header keeps its own row: Share and the menu.
 */
export function ChatHeaderActions({
  mobile,
  goToInMenu = mobile,
  activityOpen,
  onActivityOpenChange,
  projectId,
  taskId,
  checkpoints,
  activeCheckpointId,
  onSelectCheckpoint,
  loadedCount,
  hasMore,
  pageLoading,
  onLoadEarlier,
  activity,
  sharing,
  onRenameChat,
  onSearchChat,
  onOpenApps,
  onNewChat,
  onViewProjectChats,
  views = [],
  onPublish = null,
  onClose,
}: ChatHeaderActionsProps): ReactElement {
  const navigate = useNavigate();
  const duplicateTask = useTaskStore((s) => s.duplicateTask);
  const [menuOpen, setMenuOpen] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  // A tracked chat shows the task header itself, so the header row only offers tracking.
  const trackTask = useTrackTask(taskId ?? "", projectId);
  const archiveItem = useChatArchiveItem(trackTask.detail);
  // The task's status and Untrack are rows of the menu, not a chip in the header.
  const taskMenu = useTaskMenuItems(taskId ?? "");
  // The bell moves into the menu: a phone header has no room for it, a desktop keeps its row quiet.
  const chatV1 = useAuthStore((s) => isChatV1Enabled(s.user));
  const bellInMenu = chatV1 && !!taskId;
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  // Scheduled is a row of every chat, so a person can start scheduling from the chat they are in; a chat with
  // no schedule gets the panel's empty state, which leads to /scheduled. Its list opens once the menu has closed.
  const chatSchedules = useChatSchedules(taskId);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const scheduledItem: ChatMenuItem[] = taskId
    ? [
        {
          key: "scheduled",
          label: "Scheduled",
          icon: CalendarClock,
          onSelect: () => setScheduledOpen(true),
          afterClose: true,
        },
      ]
    : [];
  const scheduledPanel = (
    <ChatScheduledPanel data={chatSchedules} open={scheduledOpen} onNavigate={() => setScheduledOpen(false)} />
  );

  const handleDuplicate = async () => {
    if (!taskId || duplicating) return;
    setDuplicating(true);
    try {
      await duplicateAndOpenChat({ duplicateTask: () => duplicateTask(taskId), navigate });
    } finally {
      setDuplicating(false);
    }
  };

  // The popover loads the collaborators when it opens from its own glyph; a menu row opens it directly, so it asks too.
  const handleOpenShare = () => {
    sharing?.onOpen();
    onActivityOpenChange(false);
    setShareOpen(true);
  };

  const appsItem: ChatMenuItem = { key: "apps", label: "Apps", icon: Puzzle, onSelect: onOpenApps };
  const shareAvailable = !!projectId && !!sharing;
  // Search, Rename, Duplicate, History, Notifications: the chat's own actions.
  const actionItems: ChatMenuItem[] = [
    // Opens once the menu has closed, so the search field keeps the focus it takes.
    { key: "search", label: "Search in chat", icon: Search, onSelect: onSearchChat, afterClose: true },
    ...(onRenameChat ? [{ key: "rename", label: "Rename chat", icon: PencilIcon, onSelect: onRenameChat }] : []),
    ...(taskId
      ? [
          {
            key: "duplicate",
            label: duplicating ? "Duplicating…" : "Duplicate chat",
            icon: DuplicateIcon,
            disabled: duplicating,
            // Stays open so the loading state is visible until the new tab takes focus.
            keepOpen: true,
            onSelect: () => void handleDuplicate(),
          },
        ]
      : []),
    // History opens once the menu has closed: a popover hanging from the menu button on a desktop, a sheet on a phone.
    {
      key: "history",
      label: "History",
      icon: Clock,
      onSelect: () => onActivityOpenChange(true),
      afterClose: true,
    },
    ...(bellInMenu ? [{ key: "notify", label: "Notifications", icon: Bell, onSelect: () => setNotifyOpen(true) }] : []),
  ];
  // The chat as a task: its status, Track or Untrack, Archive for a person's task.
  const taskItems: ChatMenuItem[] = [
    ...taskMenu.items.filter((item) => item.key === "task-status" || item.key === "task-assign"),
    ...(trackTask.available
      ? [{ key: "track", label: "Track as task", icon: ListTodo, disabled: trackTask.busy, onSelect: trackTask.track }]
      : []),
    ...taskMenu.items.filter((item) => item.key === "task-untrack"),
    ...(archiveItem ? [archiveItem] : []),
  ];
  // A desktop's views: Preview first (the header's icon opens it too), the rest, then Apps.
  const previewItem = views.find((view) => view.key === "preview");
  const desktopViews = [...(previewItem ? [previewItem] : []), ...views.filter((view) => view !== previewItem)];
  // The header's Share glyph is also a menu row; the popover hangs from it and opens once the menu has closed.
  // Publish has no button of its own.
  const shareItems: ChatMenuItem[] = [
    ...(shareAvailable
      ? [{ key: "share", label: "Share", icon: Share, onSelect: () => handleOpenShare(), afterClose: true }]
      : []),
    ...(onPublish ? [{ key: "publish", label: "Publish", icon: Globe, onSelect: onPublish }] : []),
  ];
  // One menu on every screen: the chat's actions, the task, the views (Preview first), then Share and Publish.
  // A phone, which has no tab strip or sidebar beside the chat, keeps its ways out under "Go to".
  const menuGroups: ChatMenuGroup[] = [
    { key: "chat", label: "", items: actionItems },
    { key: "task", label: "", items: taskItems },
    {
      key: "views",
      label: "",
      items: [...desktopViews, ...scheduledItem, ...(desktopViews.length > 0 ? [appsItem] : [])],
    },
    { key: "share", label: "", items: shareItems },
    {
      key: "go",
      label: "Go to",
      items:
        mobile && goToInMenu
          ? [
              ...(onViewProjectChats
                ? [{ key: "chats", label: "All chats", icon: LayoutList, onSelect: onViewProjectChats }]
                : []),
              { key: "new", label: "New chat", icon: Plus, onSelect: onNewChat },
            ]
          : [],
    },
  ];

  const closeButton = onClose ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close chat"
          className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Close</TooltipContent>
    </Tooltip>
  ) : null;
  const shareControl =
    projectId && sharing ? (
      <AgentTaskSharingPopover
        {...sharing}
        onOpen={() => {
          sharing.onOpen();
          onActivityOpenChange(false);
        }}
        closeWhen={activityOpen}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />
    ) : null;
  const notifyMenu = taskId ? (
    <ChatNotifyMenu
      chatId={taskId}
      kind="agent"
      {...(bellInMenu ? { controlled: { open: notifyOpen, onOpenChange: setNotifyOpen } } : {})}
    />
  ) : null;
  const trackDialog = trackTask.available ? <TrackTaskDialog track={trackTask} projectId={projectId} /> : null;

  if (!mobile) {
    return (
      <div className="flex shrink-0 items-center gap-2">
        {notifyMenu}
        {trackDialog}
        <div className="flex items-center gap-1">
          {shareControl}
          {/* History is a menu row; its popover hangs from the menu button. */}
          <Popover open={activityOpen} onOpenChange={onActivityOpenChange}>
            <PopoverAnchor asChild>
              {/* The assignee list (a row of the menu) hangs from the menu button. */}
              <div className="relative flex">
                <ChatMenu mobile={false} open={menuOpen} onOpenChange={setMenuOpen} groups={menuGroups} />
                {taskMenu.dialog}
                {/* The Scheduled list hangs from the menu button too, like History. */}
                <Popover open={scheduledOpen} onOpenChange={setScheduledOpen}>
                  <PopoverAnchor asChild>
                    <span aria-hidden className="pointer-events-none absolute inset-0" />
                  </PopoverAnchor>
                  <PopoverContent align="end" className="max-h-[70dvh] w-96 overflow-y-auto">
                    {scheduledPanel}
                  </PopoverContent>
                </Popover>
              </div>
            </PopoverAnchor>
            <PopoverContent align="end" className="w-80">
              <Tabs defaultValue="messages" className="gap-3">
                <TabsList className="w-full" aria-label="History view">
                  <TabsTrigger value="messages">Messages</TabsTrigger>
                  {projectId ? <TabsTrigger value="activity">Activity</TabsTrigger> : null}
                </TabsList>
                <TabsContent value="messages">
                  <ChatCheckpointList
                    checkpoints={checkpoints}
                    activeCheckpointId={activeCheckpointId}
                    onSelect={onSelectCheckpoint}
                  />
                  <div className="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3 text-xs text-muted-foreground">
                    <span>
                      {loadedCount} loaded
                      {hasMore ? " · earlier messages available" : " · start reached"}
                    </span>
                    {hasMore ? (
                      <Button type="button" variant="outline" size="sm" disabled={pageLoading} onClick={onLoadEarlier}>
                        {pageLoading ? "Loading…" : "Load earlier"}
                      </Button>
                    ) : null}
                  </div>
                </TabsContent>
                {projectId ? (
                  <TabsContent value="activity">
                    <ProjectActivityFeed activity={activity} />
                  </TabsContent>
                ) : null}
              </Tabs>
            </PopoverContent>
          </Popover>
        </div>
        {closeButton}
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-2">
      {notifyMenu}
      {trackDialog}
      {taskMenu.dialog}
      <div className="flex items-center gap-1">
        {/* History is a menu row; its sheet opens once the menu has closed. */}
        <MobileActionDrawer open={activityOpen} onOpenChange={onActivityOpenChange} title="History">
          <MobileChatHistory
            checkpoints={checkpoints}
            activeCheckpointId={activeCheckpointId}
            onSelect={(id) => {
              onSelectCheckpoint(id);
              onActivityOpenChange(false);
            }}
            loadedCount={loadedCount}
            hasMore={hasMore}
            loadingMore={pageLoading}
            onLoadEarlier={onLoadEarlier}
            {...(projectId ? { activity: <ProjectActivityFeed activity={activity} /> } : {})}
          />
        </MobileActionDrawer>
        <MobileActionDrawer open={scheduledOpen} onOpenChange={setScheduledOpen} title="Scheduled">
          {scheduledPanel}
        </MobileActionDrawer>
        {shareControl}
        <ChatMenu mobile open={menuOpen} onOpenChange={setMenuOpen} groups={menuGroups} />
      </div>
      {closeButton}
    </div>
  );
}
