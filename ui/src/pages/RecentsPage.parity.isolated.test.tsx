import { expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const task = {
  id: "legacy",
  title: "Legacy chat",
  createdAt: "2026-05-30T10:00:00Z",
  updatedAt: "2026-05-30T10:00:00Z",
  status: "draft",
  createdBy: "viewer",
};
const empty = () => null;
let chatV1 = false;
let locationSearch = "";
let listedPeople: unknown = "unset";
let listExcluded: ReadonlySet<string> | undefined;
let renderedRows: ReactNode[] = [];
let taskPages: { pageTasks: (typeof task)[]; error: unknown; loading?: boolean } = {
  pageTasks: [task],
  error: null,
};
let mixedRendered = false;
let peopleRows: unknown[] = [];
let peopleFeed = { loaded: true, error: false };
const navigations: unknown[][] = [];
let needsYouRows: ReturnType<typeof inboxRow>[] = [];
const inboxRow = (id: string, kind: "agent" | "dm") => ({
  type: "unread" as const,
  chat: { id, kind, title: id },
  actor: { kind: "person" as const, name: "Daria" },
  count: 1,
  sub: "",
  createdAt: "2026-05-30T10:00:00Z",
  targetId: id,
  lastActivityAt: "2026-05-30T10:00:00Z",
});
const router = await import("react-router-dom");
const { keptSection } = await import("@/components/nav/keep-section");
const { sectionForPath } = await import("@/components/nav/section-for-path");
mock.module("react-router-dom", () => ({
  ...router,
  useNavigate:
    () =>
    (...args: unknown[]) => {
      navigations.push(args);
    },
  useLocation: () => ({ pathname: "/recents", search: locationSearch, hash: "", state: null, key: "test" }),
  useNavigationType: () => "POP",
}));
mock.module("@/api/teams", () => ({ getTeamMembers: async () => ({ members: [] }) }));
// Where New chat opens has its own tests (lib/__tests__/studio-home.test.tsx).
mock.module("@/lib/new-chat-destination", () => ({ newChatPath: () => "/recents" }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (s: (state: { user: { id: string; name: string } }) => unknown) =>
    s({ user: { id: "viewer", name: "Roman", featureFlags: { chat_v1: chatV1 } } } as never),
}));
mock.module("@/stores/task-store", () => ({
  claimTaskFetchSequence: () => 0,
  useTaskStore: (s: (state: { tasks: unknown[]; pendingRemovalIds: object; taskListMutations: object }) => unknown) =>
    s({ tasks: [], pendingRemovalIds: {}, taskListMutations: {} }),
}));
const inbox = await import("@/stores/inbox-read-store");
mock.module("@/stores/inbox-read-store", () => ({
  ...inbox,
  useInboxReadStore: (s: (state: { readAt: object }) => unknown) => s({ readAt: {} }),
  isTaskUnread: () => false,
}));
mock.module("@/hooks/use-recents-task-pages", () => ({
  useRecentsTaskPages: () => ({ loading: false, ...taskPages, loadingMore: false, hasMore: false }),
}));
mock.module("@/hooks/use-recents-load-more", () => ({ useRecentsLoadMore: () => () => {} }));
mock.module("@/hooks/use-dashboard-scroll-restoration", () => ({
  useDashboardScrollRestoration: () => ({ recordCardClick: () => {}, highlightedCardId: null }),
}));
mock.module("@/components/recents/use-needs-you", () => ({
  useNeedsYou: () => ({
    enabled: true,
    rows: needsYouRows,
    needsYou: needsYouRows.length,
    byZone: { tasks: 1, messages: 1, messagesDot: 0 },
    nextCursor: null,
    error: false,
    refresh: async () => {},
    loadMore: async () => {},
  }),
}));
mock.module("@/hooks/use-app-update-safety", () => ({ useAppUpdateAutoReloadScope: () => {} }));
mock.module("@/components/project/recents/use-recents-overview", () => ({
  useRecentsOverview: () => ({ enoughChats: false }),
}));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({ useMobileViewport: () => false }));
mock.module("@/components/project/recents-mobile/use-mobile-chat-row-actions", () => ({
  useMobileChatRowActions: () => ({}),
}));
mock.module("@/components/project/recents-mobile/MobileRecentsTabs", () => ({
  MobileRecentsHeader: empty,
  useMobileRecentsTab: () => ["chats", () => {}],
}));
const realPeople = await import("@/components/project/people-recents");
const ui = await import("@/components/ui");
// Inspect the real conversation choices inline without a portal.
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
mock.module("@/components/ui", () => ({
  ...ui,
  DropdownMenu: passthrough,
  DropdownMenuTrigger: passthrough,
  DropdownMenuContent: passthrough,
  DropdownMenuItem: ({ children }: { children?: ReactNode }) => (
    <button type="button" role="menuitem">
      {children}
    </button>
  ),
}));
mock.module("@/components/project/people-recents", () => ({
  ...realPeople,
  usePeopleRecents: () => ({ rows: peopleRows, enabled: chatV1, refresh: () => {}, ...peopleFeed }),
  RecentsWireMarkers: () => <span>unexpected actions</span>,
  MixedRecents: ({
    items,
    renderLegacy,
    people,
    excludeIds,
  }: {
    items: (typeof task)[];
    renderLegacy: (item: typeof task, index: number, row: undefined) => ReactNode;
    people?: boolean | "with-agent";
    excludeIds?: ReadonlySet<string>;
  }) => {
    listedPeople = people;
    listExcluded = excludeIds;
    mixedRendered = true;
    renderedRows = items.map((item, index) => renderLegacy(item, index, undefined));
    return renderedRows;
  },
}));
const modules: Record<string, string[]> = {
  "@/components/new-task/new-task-starter-chips": ["NewTaskStarterChips"],
  "@/components/project/floating-new-chat-composer": ["FloatingNewChatComposer"],
  "@/components/project/recents/RecentsActionsMenu": ["RecentsActionsMenu"],
  "@/components/project/recents/RecentsPagination": ["RecentsLoadMore", "RecentsSearchingOlder"],
  "@/components/project/recents/RecentsSearchInput": ["RecentsSearchInput"],
  "@/components/project/recents/RecentsWidgets": ["RecentsWidgets"],
  "@/components/project/recents-mobile/MobileChatPeek": ["MobileChatPeek"],
  "@/components/project/recents-mobile/MobileGenerationRow": ["MobileGenerationRow"],
  "@/components/project/recents-mobile/MobileRenameChatSheet": ["MobileRenameChatSheet"],
  "@/components/shell/phone-dock-scrim": ["PhoneDockScrim"],
};
for (const [path, names] of Object.entries(modules))
  mock.module(path, () => Object.fromEntries(names.map((name) => [name, empty])));
const { RecentsPage } = await import("./RecentsPage");
test("rendered flag-off RecentsPage retains the legacy compact date column", () => {
  const html = renderToStaticMarkup(<RecentsPage />);
  expect(html).toContain("Legacy chat");
  expect(html).toContain("sm:w-32");
  expect(html).not.toContain("sm:w-48");
  expect(html).not.toContain("unexpected actions");
  expect(html).not.toContain('aria-label="New conversation"');
});

test("enabled desktop Recents header no longer carries the conversation entry points (they live in Messages)", () => {
  chatV1 = true;
  const html = renderToStaticMarkup(<RecentsPage />);
  const header = html.slice(html.indexOf('id="recents-heading"'));
  expect(header).not.toContain('aria-label="New conversation"');
});

test("Recents lists people chats only when it was opened from Chats", () => {
  chatV1 = true;
  locationSearch = "";
  renderToStaticMarkup(<RecentsPage />);
  expect(listedPeople).toBe(false);
  locationSearch = "?in=chats";
  renderToStaticMarkup(<RecentsPage />);
  expect(listedPeople).toBe(true);
  locationSearch = "";
});

test("a failed agent-chat load keeps the people chats that loaded, with the retry notice", () => {
  chatV1 = true;
  locationSearch = "?in=chats";
  taskPages = { pageTasks: [], error: new Error("agent chats failed") };
  peopleRows = [
    {
      id: "group-1",
      kind: "group_chat",
      title: "Landing page sprint",
      unread: false,
      muted: false,
      lastActivityAt: "2026-05-30T11:00:00Z",
    },
  ];
  const html = renderToStaticMarkup(<RecentsPage />);
  taskPages = { pageTasks: [task], error: null };
  peopleRows = [];
  locationSearch = "";
  expect(html).not.toContain("Couldn&#x27;t load your chats");
  expect(html).not.toContain("Couldn’t load your chats");
  expect(html).toContain("couldn&#x27;t refresh the full list");
});

test("a failed agent-chat load with no people chats still shows the failure and Retry", () => {
  chatV1 = true;
  locationSearch = "?in=chats";
  taskPages = { pageTasks: [], error: new Error("agent chats failed") };
  const html = renderToStaticMarkup(<RecentsPage />);
  taskPages = { pageTasks: [task], error: null };
  locationSearch = "";
  expect(html).toContain("load your chats");
  expect(html).toContain("Retry");
});

const withPeopleFeed = (feed: typeof peopleFeed, rows: unknown[], render: () => string) => {
  chatV1 = true;
  locationSearch = "?in=chats";
  taskPages = { pageTasks: [], error: null };
  peopleFeed = feed;
  peopleRows = rows;
  try {
    return render();
  } finally {
    taskPages = { pageTasks: [task], error: null };
    peopleFeed = { loaded: true, error: false };
    peopleRows = [];
    locationSearch = "";
  }
};
const groupRow = {
  id: "group-1",
  kind: "group_chat",
  title: "Landing page sprint",
  unread: false,
  muted: false,
  lastActivityAt: "2026-05-30T11:00:00Z",
};

test("a failed people-chat load shows the failure and Retry, not 'No chats yet'", () => {
  const html = withPeopleFeed({ loaded: true, error: true }, [], () => renderToStaticMarkup(<RecentsPage />));
  expect(html).toContain("load your chats");
  expect(html).toContain("Retry");
  expect(html).not.toContain("No chats yet");
});

test("people chats kept through a failed refresh stay listed beside the retry notice", () => {
  const html = withPeopleFeed({ loaded: true, error: true }, [groupRow], () => renderToStaticMarkup(<RecentsPage />));
  expect(html).not.toContain("load your chats");
  expect(html).toContain("couldn&#x27;t refresh the full list");
});

test("a people-chat load still in flight is neither 'No chats yet' nor a failure", () => {
  const html = withPeopleFeed({ loaded: false, error: false }, [], () => renderToStaticMarkup(<RecentsPage />));
  expect(html).not.toContain("No chats yet");
  expect(html).not.toContain("load your chats");
});

test("agent chats that loaded stay on screen while the people-chat load is still in flight", () => {
  chatV1 = true;
  locationSearch = "?in=chats";
  peopleFeed = { loaded: false, error: false };
  const html = renderToStaticMarkup(<RecentsPage />);
  peopleFeed = { loaded: true, error: false };
  locationSearch = "";
  expect(html).toContain("Legacy chat");
});

test("people chats that loaded stay on screen while the agent-chat load is still in flight", () => {
  mixedRendered = false;
  const html = withPeopleFeed({ loaded: true, error: false }, [groupRow], () => {
    taskPages = { pageTasks: [], error: null, loading: true };
    return renderToStaticMarkup(<RecentsPage />);
  });
  expect(mixedRendered).toBe(true);
  expect(html).not.toContain("No chats yet");
});

test("Chats state kept after chat_v1 went off does not wait for a people feed that never loads", () => {
  const html = withPeopleFeed({ loaded: false, error: false }, [], () => {
    chatV1 = false;
    return renderToStaticMarkup(<RecentsPage />);
  });
  expect(html).toContain("No chats yet");
});

test("a failed people-chat load does not touch Tasks' Recents", () => {
  chatV1 = true;
  locationSearch = "";
  peopleFeed = { loaded: true, error: true };
  const html = renderToStaticMarkup(<RecentsPage />);
  peopleFeed = { loaded: true, error: false };
  expect(html).not.toContain("load your chats");
  expect(html).not.toContain("couldn&#x27;t refresh the full list");
});

test("an agent chat opened from Chats' Recents keeps the Chats panel; from Tasks it does not", async () => {
  chatV1 = true;
  // The page's navigate call is replayed through a real router, and the section the panel shows is read from the
  // resulting location the way useNavSection reads it.
  const open = async (search: string) => {
    locationSearch = search;
    navigations.length = 0;
    renderToStaticMarkup(<RecentsPage />);
    (renderedRows[0] as { props: { onClick: () => void } }).props.onClick();
    locationSearch = "";
    const memory = router.createMemoryRouter([{ path: "*", element: null }], { initialEntries: ["/recents"] });
    const [to, options] = navigations.at(-1) as [string, router.NavigateOptions | undefined];
    await memory.navigate(to, options);
    const { pathname, state: next } = memory.state.location;
    memory.dispose();
    return { pathname, section: keptSection(next) ?? sectionForPath(pathname) };
  };
  expect(await open("?in=chats")).toEqual({ pathname: "/tasks/legacy", section: "messages" });
  expect(await open("")).toEqual({ pathname: "/tasks/legacy", section: "tasks" });
});

test("only the chats the Needs you block draws leave the list: an unread DM stays in it", () => {
  chatV1 = true;
  needsYouRows = [inboxRow("agent-needs-you", "agent"), inboxRow("dm-needs-you", "dm")];
  renderToStaticMarkup(<RecentsPage />);
  needsYouRows = [];
  expect(listExcluded?.has("agent-needs-you")).toBe(true);
  expect(listExcluded?.has("dm-needs-you")).toBe(false);
});

const { PersonalRecentsRail } = await import("@/components/project/personal-sidebar-view");
test("personal Recents rail never carries the conversation menu, with chat_v1 on or off", () => {
  for (const enabled of [false, true]) {
    chatV1 = enabled;
    const html = renderToStaticMarkup(
      <ui.SidebarProvider>
        <PersonalRecentsRail
          recentsActive
          recentsCollapsed={false}
          setRecentsCollapsed={() => {}}
          onOpenRecents={() => {}}
          recentTasks={[]}
          unreadCount={0}
          activeTaskId={null}
          readAt={{}}
          onSelectRecentTask={() => {}}
          onRenameRecentTask={async () => {}}
          onArchiveChat={() => {}}
          onMarkRecentUnread={() => {}}
          onOpenRecentTaskInTab={() => {}}
        />
      </ui.SidebarProvider>,
    );
    expect(html.includes('aria-label="New conversation"')).toBe(false);
    expect(html.includes('role="menuitem">New group')).toBe(false);
    expect(html.includes('role="menuitem">New chat')).toBe(false);
  }
});
