import { HugeiconsIcon } from "@hugeicons/react";
import {
  AppWindow,
  BookOpen,
  Clock,
  FolderClosed,
  Globe,
  LayoutList,
  Link2,
  Puzzle,
  Server,
  Settings,
  Share,
} from "lucide-react";
import { type ReactElement, type ReactNode, useRef, useState } from "react";
import { ProjectToolsDrawer } from "@/components/agent-tools/ProjectToolsSheet";
import { PencilIcon } from "@/components/icons";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { ProjectActivityFeed } from "@/components/project/ProjectActivityFeed";
import { useProjectToolsActions } from "@/components/project/use-project-tools-actions";
import { ChatMenu, type ChatMenuGroup, type ChatMenuItem } from "@/components/task/chat-menu";
import {
  Button,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import type { ProjectViewMode } from "@/lib/project-view-mode";
import { TABLET_TOUCH_BUTTON, TABLET_TOUCH_TOOLBAR } from "@/lib/tablet-touch";
import { cn } from "@/lib/utils";

interface ProjectHeaderActionsProps {
  projectId: string;
  /** The open view, marked in the menu's Views group. */
  mode: ProjectViewMode;
  /** Server is a view only for a project that has one. */
  showServer: boolean;
  /** The viewer may start chats in the project. */
  canCreateChat: boolean;
  /** Set when the viewer may rename the project from the menu. */
  onRename?: () => void;
  onNewChat: () => void;
  onModeChange: (mode: ProjectViewMode) => void;
  /** Absent when this app offers no browser tabs: no Browser row. */
  onOpenBrowser?: () => void;
  /** Opens the project's Settings on its Publishing tab. */
  onPublish: () => void;
  /** Source path so the Apps page can render a contextual back-arrow. */
  from: string;
  /** The people-and-access panel; null until the project has loaded. */
  sharingPanel: ReactNode;
  activity: Parameters<typeof ProjectActivityFeed>[0]["activity"];
}

/**
 * The desktop project header's controls: New chat, Share and one More menu that holds everything
 * else, grouped — the project's own actions, its views, its tools, share and publish. It replaced a
 * row of bare glyphs and a vertical rail whose Apps button repeated the skills-and-apps menu.
 * A phone keeps its own header and tab row.
 */
export function ProjectHeaderActions({
  projectId,
  mode,
  showServer,
  canCreateChat,
  onRename,
  onNewChat,
  onModeChange,
  onOpenBrowser,
  onPublish,
  from,
  sharingPanel,
  activity,
}: ProjectHeaderActionsProps): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const tools = useProjectToolsActions({ projectId, taskId: null, from });

  // The history popover hangs from the More button but has no trigger of its own, so Radix would drop
  // focus when it closes: hand it back to More unless the user clicked somewhere else on purpose.
  const menuAnchorRef = useRef<HTMLDivElement>(null);
  const interactedOutside = useRef(false);
  const handleActivityCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    if (!interactedOutside.current) menuAnchorRef.current?.querySelector("button")?.focus();
    interactedOutside.current = false;
  };

  // One popover at a time: the history hangs from the menu button, the share panel from its glyph.
  const handleActivityOpenChange = (open: boolean) => {
    setActivityOpen(open);
    if (open) setShareOpen(false);
  };
  const handleShareOpenChange = (open: boolean) => {
    setShareOpen(open);
    if (open) setActivityOpen(false);
  };

  const view = (key: ProjectViewMode, label: string, icon: ChatMenuItem["icon"]): ChatMenuItem => ({
    key,
    label,
    icon,
    active: mode === key,
    onSelect: () => onModeChange(key),
  });

  const menuGroups: ChatMenuGroup[] = [
    {
      key: "project",
      label: "",
      items: [
        ...(onRename ? [{ key: "rename", label: "Rename project", icon: PencilIcon, onSelect: onRename }] : []),
        // History opens once the menu has closed: a popover hanging from the menu button.
        {
          key: "history",
          label: "History",
          icon: Clock,
          onSelect: () => handleActivityOpenChange(true),
          afterClose: true,
        },
      ],
    },
    {
      key: "views",
      label: "",
      items: [
        view("chats", "Chats", LayoutList),
        view("files", "Files", FolderClosed),
        ...(showServer ? [view("server", "Server", Server)] : []),
        view("settings", "Settings", Settings),
        view("skills", "Skills", BookOpen),
      ],
    },
    {
      key: "tools",
      label: "",
      items: [
        { key: "apps", label: "Apps", icon: Puzzle, onSelect: () => void tools.openApps() },
        { key: "connected", label: "Connected", icon: Link2, onSelect: tools.openConnected },
        ...(onOpenBrowser ? [{ key: "browser", label: "Browser", icon: AppWindow, onSelect: onOpenBrowser }] : []),
      ],
    },
    {
      key: "share",
      label: "",
      items: [
        ...(sharingPanel
          ? [
              {
                key: "share",
                label: "Share",
                icon: Share,
                onSelect: () => handleShareOpenChange(true),
                afterClose: true,
              },
            ]
          : []),
        { key: "publish", label: "Publish", icon: Globe, onSelect: onPublish },
      ],
    },
  ];

  return (
    <div className={cn("flex shrink-0 items-center gap-1", TABLET_TOUCH_TOOLBAR)}>
      {canCreateChat ? (
        // The Projects page's "New project" button, as is: Maia's default pill, its plus glyph and touch size.
        <div className="contents style-maia">
          <Button type="button" aria-label="New chat" onClick={onNewChat} className={cn("mr-1", TABLET_TOUCH_BUTTON)}>
            <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} aria-hidden data-icon="inline-start" />
            New chat
          </Button>
        </div>
      ) : null}
      {sharingPanel ? (
        <Popover open={shareOpen} onOpenChange={handleShareOpenChange}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Share"
                  className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                >
                  <Share className="size-3.5" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>People, access and link</TooltipContent>
          </Tooltip>
          <PopoverContent align="end" className="w-96">
            {sharingPanel}
          </PopoverContent>
        </Popover>
      ) : null}
      <Popover open={activityOpen} onOpenChange={handleActivityOpenChange}>
        <PopoverAnchor asChild>
          <div ref={menuAnchorRef} className="relative flex" onPointerEnter={tools.prefetchToolCount}>
            <ChatMenu mobile={false} subject="Project" open={menuOpen} onOpenChange={setMenuOpen} groups={menuGroups} />
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="end"
          className="w-80"
          onInteractOutside={() => {
            interactedOutside.current = true;
          }}
          onCloseAutoFocus={handleActivityCloseAutoFocus}
        >
          <ProjectActivityFeed activity={activity} />
        </PopoverContent>
      </Popover>
      <ProjectToolsDrawer {...tools.drawerProps} />
    </div>
  );
}
