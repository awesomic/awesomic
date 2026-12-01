import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";

// AGENTS.md § Conditional gotchas: an unmocked `@/...` module in the render
// tree cascades into silently dropped tests, so everything below the header's
// own controls is stubbed. The two presentation primitives are NOT stubbed
// away: the drawer and the popover keep the `data-slot` names the real ones
// carry, so the assertions read the same shape a phone reads at runtime.
let mobileFlag = false;

const slot =
  (name: string) =>
  ({ children }: { children?: ReactNode }) => <div data-slot={name}>{children}</div>;
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;

mock.module("@/components/task-header/TrackTaskAction", () => ({
  TrackTaskAction: () => null,
  TrackTaskDialog: () => null,
  useTrackTask: () => ({ available: false, busy: false, track: () => {} }),
}));
let archiveItem: { key: string; label: string; icon: () => null; onSelect: () => void } | null = null;
mock.module("@/components/task/use-chat-archive-item", () => ({ useChatArchiveItem: () => archiveItem }));
mock.module("@/components/task-header/use-task-menu-items", () => ({
  useTaskMenuItems: () => ({ items: [], dialog: null }),
}));
mock.module("@/components/chat-notify/ChatNotifyMenu", () => ({ ChatNotifyMenu: () => null }));
mock.module("@/components/ui", () => ({
  DropdownMenu: passthrough,
  DropdownMenuContent: slot("menu-content"),
  DropdownMenuGroup: passthrough,
  DropdownMenuItem: ({ children }: { children?: ReactNode }) => <div data-slot="menu-item">{children}</div>,
  DropdownMenuLabel: slot("menu-label"),
  DropdownMenuRadioGroup: passthrough,
  DropdownMenuRadioItem: passthrough,
  DropdownMenuSub: passthrough,
  DropdownMenuSubContent: passthrough,
  DropdownMenuSubTrigger: passthrough,
  DropdownMenuSeparator: () => null,
  DropdownMenuTrigger: passthrough,
  Button: ({ children, ...props }: { children?: ReactNode }) => <button {...props}>{children}</button>,
  Drawer: passthrough,
  DrawerTrigger: passthrough,
  DrawerContent: slot("drawer-content"),
  DrawerHeader: slot("drawer-header"),
  DrawerTitle: slot("drawer-title"),
  Popover: passthrough,
  PopoverAnchor: passthrough,
  PopoverTrigger: passthrough,
  PopoverContent: slot("popover-content"),
  Tabs: passthrough,
  TabsContent: passthrough,
  TabsList: passthrough,
  TabsTrigger: passthrough,
  ToggleGroup: passthrough,
  ToggleGroupItem: passthrough,
  Tooltip: passthrough,
  TooltipContent: () => null,
  TooltipTrigger: passthrough,
}));
mock.module("react-router-dom", () => ({
  useNavigate: () => () => {},
}));
// The chat's schedules: none by default; the Scheduled row is there either way.
let chatSchedules: { id: string }[] = [];
mock.module("@/hooks/use-chat-schedules", () => ({
  useChatSchedules: () => ({ schedules: chatSchedules }),
}));
mock.module("@/components/task/ChatScheduledPanel", () => ({
  ChatScheduledPanel: () => <div data-scheduled-panel="true" />,
}));
mock.module("@/stores/task-store", () => ({
  useTaskStore: (select: (state: { duplicateTask: () => Promise<null> }) => unknown) =>
    select({ duplicateTask: async () => null }),
}));
mock.module("@/components/chat/ChatCheckpointNavigator", () => ({
  ChatCheckpointList: () => null,
}));
mock.module("@/components/project/ProjectActivityFeed", () => ({
  ProjectActivityFeed: () => null,
}));
mock.module("@/components/project/ProjectSharePanel", () => ({
  ProjectSharePanel: () => <div data-share-panel="true" />,
}));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({
  useMobileViewport: () => mobileFlag,
}));
mock.module("@/components/ui/mobile-menu", () => ({
  MOBILE_MENU_CONTENT_CLASS: "mobile-menu",
  MOBILE_MENU_TRIGGER_CLASS: "mobile-menu-trigger",
}));

const { ChatHeaderActions } = await import("../ChatHeaderActions");

const sharing = {
  taskNotification: { following: false, busy: false, toggle: () => {} },
  project: { id: "project-1", name: "Launch", visibility: "private", collaborators: [] },
  teamName: "Awesomic",
  shareUrl: "https://studio.example.test/tasks/task-1",
  workspace: {
    collaborators: [],
    teamMembers: [],
    collaborationBusy: false,
    handleChangeVisibility: () => {},
    handleChangeDefaultAccess: () => {},
    handleAddCollaborator: () => {},
    handleUpdateCollaborator: () => {},
    handleDeleteCollaborator: () => {},
  },
  onCopyLink: () => {},
} as unknown as Parameters<typeof ChatHeaderActions>[0]["sharing"];

const views = [
  { key: "files", label: "Files", icon: () => <span />, onSelect: () => {} },
  { key: "preview", label: "Preview", icon: () => <span />, onSelect: () => {} },
];

function render(
  mobile: boolean,
  options: { projectId?: string | null; onRenameChat?: () => void; onPublish?: () => void; noViews?: boolean } = {},
): string {
  mobileFlag = mobile;
  const projectId = options.projectId === undefined ? "project-1" : options.projectId;
  return renderToString(
    <ChatHeaderActions
      mobile={mobile}
      activityOpen
      onActivityOpenChange={() => {}}
      projectId={projectId}
      taskId="task-1"
      checkpoints={[]}
      activeCheckpointId={null}
      onSelectCheckpoint={() => {}}
      loadedCount={12}
      hasMore
      pageLoading={false}
      onLoadEarlier={() => {}}
      activity={[]}
      sharing={projectId ? sharing : null}
      onSearchChat={() => {}}
      onOpenApps={() => {}}
      onNewChat={() => {}}
      {...(projectId ? { onViewProjectChats: () => {} } : {})}
      {...(options.onRenameChat ? { onRenameChat: options.onRenameChat } : {})}
      views={options.noViews ? [] : views}
      {...(options.onPublish ? { onPublish: options.onPublish } : {})}
    />,
  );
}

const count = (html: string, needle: string): number => html.split(needle).length - 1;

describe("ChatHeaderActions presentation", () => {
  test("offers no native CLI view toggle in either layout", () => {
    for (const mobile of [true, false]) {
      const html = render(mobile);
      expect(html).not.toContain("Native CLI view");
      expect(html).not.toContain("Awesomic view");
    }
  });

  test("a phone's header keeps the desktop's quiet row: a Share glyph and the menu, with History in the menu", () => {
    const html = render(true);
    expect(count(html, 'aria-label="Share"')).toBe(1);
    expect(html).not.toContain('aria-label="History"');
    expect(count(html, 'aria-label="Chat menu"')).toBe(1);
    expect(html.indexOf('aria-label="Share"')).toBeLessThan(html.indexOf('aria-label="Chat menu"'));
    // History, Scheduled, Sharing and the menu itself open as bottom drawers.
    expect(count(html, 'data-slot="drawer-content"')).toBe(4);
    expect(count(html, 'data-slot="popover-content"')).toBe(0);
  });

  test("a phone's menu has the desktop's groups in its order, then its ways out", () => {
    const page = render(true, { onRenameChat: () => {}, onPublish: () => {} });
    // The History sheet has its own title ahead of the menu; the menu's rows start at its first action.
    const html = page.slice(page.indexOf(">Search in chat<"));
    const order = [
      "Search in chat",
      "Rename chat",
      "Duplicate chat",
      "History",
      "Preview",
      "Files",
      "Apps",
      "Share",
      "Publish",
      "Go to",
      "All chats",
      "New chat",
    ].map((label) => html.indexOf(`>${label}<`));
    for (const index of order) expect(index).toBeGreaterThan(-1);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(page).not.toContain("This chat");
  });

  test("the Scheduled row sits between the views and Apps in every chat, with or without schedules", () => {
    // The Scheduled sheet has its own title; the menu's rows start at its first action.
    const menuRows = (page: string) => page.slice(page.indexOf(">Search in chat<"));
    const inOrder = (html: string) => {
      const order = ["Preview", "Files", "Scheduled", "Apps"].map((label) => html.indexOf(`>${label}<`));
      for (const index of order) expect(index).toBeGreaterThan(-1);
      expect([...order].sort((x, y) => x - y)).toEqual(order);
    };
    // A chat with no schedule still offers the row: it is how a person starts scheduling from the chat.
    inOrder(menuRows(render(true)));
    expect(menuRows(render(false))).toContain(">Scheduled<");
    chatSchedules = [{ id: "schedule-1" }];
    try {
      inOrder(menuRows(render(true)));
      expect(menuRows(render(false))).toContain(">Scheduled<");
    } finally {
      chatSchedules = [];
    }
  });

  test("the Scheduled row stays when the page passes no header views", () => {
    expect(render(false, { noViews: true })).toContain(">Scheduled<");
  });

  test("a person's task offers Archive task in the chat menu; an agent's chat does not", () => {
    expect(render(true)).not.toContain("Archive task");
    archiveItem = { key: "archive", label: "Archive task", icon: () => null, onSelect: () => {} };
    try {
      expect(render(true)).toContain("Archive task");
    } finally {
      archiveItem = null;
    }
  });

  test("a phone's History drawer carries the checkpoints and the activity feed", () => {
    const html = render(true);
    expect(html).toContain("Messages");
    expect(html).toContain("Activity");
    expect(html).toContain("Load earlier messages");
  });

  test("a desktop keeps its row quiet: a Share glyph and More, with Publish and History in the menu", () => {
    const html = render(false, { onPublish: () => {} });
    expect(count(html, 'aria-label="Share"')).toBe(1);
    expect(html).not.toContain('aria-label="History"');
    expect(count(html, 'aria-label="Chat menu"')).toBe(1);
    // Share, History and Scheduled are popovers, not bottom drawers; the last two hang from the menu button.
    expect(count(html, 'data-slot="popover-content"')).toBe(3);
    expect(count(html, 'data-slot="drawer-content"')).toBe(0);
    // Publish is a menu row only: no button of its own ahead of the menu.
    expect(count(html, ">Publish<")).toBe(1);
    expect(html.indexOf('aria-label="Share"')).toBeLessThan(html.indexOf(">Publish<"));
  });

  test("a desktop without Settings access has no Publish row", () => {
    expect(render(false)).not.toContain(">Publish<");
  });

  test("a desktop menu: the chat's actions, then the views with Preview first, then Share and Publish last; no Go to", () => {
    const html = render(false, { onRenameChat: () => {}, onPublish: () => {} });
    const order = [
      "Search in chat",
      "Rename chat",
      "Duplicate chat",
      "History",
      "Preview",
      "Files",
      "Apps",
      "Share",
      "Publish",
    ].map((label) => html.indexOf(`>${label}<`));
    for (const index of order) expect(index).toBeGreaterThan(-1);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(html).not.toContain("This chat");
    // Preview is listed once, with no heading above the views; the menu has no ways out.
    expect(count(html, ">Preview<")).toBe(1);
    for (const label of ["Go to", "All chats", "New chat"]) expect(html).not.toContain(label);
  });

  test("a chat with no project still reaches History and Rename on a phone", () => {
    const html = render(true, { projectId: null, onRenameChat: () => {} });
    expect(html).not.toContain('aria-label="Share"');
    expect(html).toContain('aria-label="Chat menu"');
    expect(html).toContain(">History<");
    expect(html).toContain("Rename chat");
    expect(html).not.toContain(">Publish<");
  });
});
