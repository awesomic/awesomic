import { describe, expect, mock, test } from "bun:test";
import type {
  SidebarNavigationChatsPage,
  SidebarNavigationPage,
  SidebarNavigationSearchPage,
} from "../../api/sidebar-navigation";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import {
  createSidebarNavigationStore,
  type SidebarNavigationApi,
  useSidebarNavigationStore,
} from "../sidebar-navigation-store";

installStoragePolyfills();

const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const REPLACEMENT_PROJECT_ID = "77777777-7777-4777-8777-777777777777";
const CHAT_ID = "55555555-5555-4555-8555-555555555555";
const OLDER_CHAT_ID = "66666666-6666-4666-8666-666666666666";
const REPLACEMENT_CHAT_ID = "88888888-8888-4888-8888-888888888888";

function chat(
  id: string,
  projectId = PROJECT_ID,
  status = "completed",
): SidebarNavigationPage["projects"][number]["chats"][number] {
  return {
    id,
    projectId,
    title: id === CHAT_ID ? "Recent" : "Older",
    status,
    activityAt: "2026-07-27T12:00:00.000Z",
    provider: null,
    sessionStatus: null,
  };
}

function project(
  id: string,
  name: string,
  chats: SidebarNavigationPage["projects"][number]["chats"] = [],
  chatsNextCursor: string | null = null,
  chatsHasMore = false,
): SidebarNavigationPage["projects"][number] {
  return {
    id,
    name,
    isFavorite: false,
    canRename: true,
    activityAt: "2026-07-27T12:00:00.000Z",
    hasRunningActivity: false,
    chats,
    chatsNextCursor,
    chatsHasMore,
  };
}

function projectsPage(
  projects: SidebarNavigationPage["projects"],
  nextCursor: string | null,
  hasMore: boolean,
): SidebarNavigationPage {
  return {
    projects,
    activeProjectId: projects[0]?.id ?? null,
    nextCursor,
    hasMore,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function page(name: string, id = PROJECT_ID): SidebarNavigationPage {
  return projectsPage([project(id, name, [], "chat-cursor", true)], "project-cursor", true);
}

function harness(overrides: Partial<SidebarNavigationApi> = {}) {
  const api: SidebarNavigationApi = {
    listSidebarNavigation: mock(async () => page("Initial")),
    searchSidebarNavigation: mock(
      async (): Promise<SidebarNavigationSearchPage> => ({ matches: [], nextCursor: null, hasMore: false }),
    ),
    listSidebarProjectChats: mock(
      async (): Promise<SidebarNavigationChatsPage> => ({
        projectId: PROJECT_ID,
        chats: [],
        nextCursor: null,
        hasMore: false,
      }),
    ),
    updateProjectName: mock(async () => undefined),
    updateChatTitle: mock(async () => undefined),
    ...overrides,
  };
  return { api, store: createSidebarNavigationStore(api) };
}

describe("sidebar navigation store", () => {
  test("rehydrates only the singleton projects and active project", async () => {
    const cachedProject = project(PROJECT_ID, "Cached");
    globalThis.localStorage.setItem(
      STORAGE_KEYS.sidebarNavigation,
      JSON.stringify({
        state: { projects: [cachedProject], activeProjectId: PROJECT_ID },
        version: 1,
      }),
    );

    await useSidebarNavigationStore.persist.rehydrate();

    expect(useSidebarNavigationStore.getState().projects).toEqual([cachedProject]);
    expect(useSidebarNavigationStore.getState().activeProjectId).toBe(PROJECT_ID);
    expect(useSidebarNavigationStore.getState().initialLoading).toBe(false);
    useSidebarNavigationStore.getState().reset();
    globalThis.localStorage.removeItem(STORAGE_KEYS.sidebarNavigation);
  });

  test("drops an incompatible persisted sidebar cache", async () => {
    const cachedProject = project(PROJECT_ID, "Old cache");
    useSidebarNavigationStore.setState({ projects: [cachedProject], activeProjectId: PROJECT_ID });
    globalThis.localStorage.setItem(
      STORAGE_KEYS.sidebarNavigation,
      JSON.stringify({
        state: { projects: [cachedProject], activeProjectId: PROJECT_ID },
        version: 0,
      }),
    );

    await useSidebarNavigationStore.persist.rehydrate();

    expect(useSidebarNavigationStore.getState().projects).toEqual([]);
    expect(useSidebarNavigationStore.getState().activeProjectId).toBeNull();
    useSidebarNavigationStore.getState().reset();
    globalThis.localStorage.removeItem(STORAGE_KEYS.sidebarNavigation);
  });

  test.each([
    ["non-array projects", { projects: "oops", activeProjectId: null }],
    ["a null project", { projects: [null], activeProjectId: null }],
    [
      "non-array chats",
      { projects: [{ ...project(PROJECT_ID, "Cached"), chats: "oops" }], activeProjectId: PROJECT_ID },
    ],
    ["a null chat", { projects: [{ ...project(PROJECT_ID, "Cached"), chats: [null] }], activeProjectId: PROJECT_ID }],
    ["a non-string active project id", { projects: [project(PROJECT_ID, "Cached")], activeProjectId: 42 }],
  ] as const)("drops a valid-version cache with %s without throwing", async (_case, state) => {
    useSidebarNavigationStore.setState({
      projects: [project(PROJECT_ID, "Warm cache")],
      activeProjectId: PROJECT_ID,
    });
    globalThis.localStorage.setItem(STORAGE_KEYS.sidebarNavigation, JSON.stringify({ state, version: 1 }));

    await useSidebarNavigationStore.persist.rehydrate();

    expect(useSidebarNavigationStore.getState().projects).toEqual([]);
    expect(useSidebarNavigationStore.getState().activeProjectId).toBeNull();
  });

  test("keeps a warm project list visible during an initial background refresh", async () => {
    const request = deferred<SidebarNavigationPage>();
    const h = harness({ listSidebarNavigation: mock(() => request.promise) });
    h.store.setState({ projects: [project(PROJECT_ID, "Cached")], activeProjectId: PROJECT_ID });

    const refresh = h.store.getState().load({});

    expect(h.store.getState().initialLoading).toBe(false);
    expect(h.store.getState().refreshing).toBe(true);
    expect(h.store.getState().projects[0]?.name).toBe("Cached");
    request.resolve(page("Fresh"));
    await refresh;
    expect(h.store.getState().projects[0]?.name).toBe("Fresh");
  });

  test("keeps stale authorized rows when a refresh fails", async () => {
    let calls = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        calls += 1;
        if (calls === 1) return page("Authorized");
        throw new Error("refresh failed");
      }),
    });

    await h.store.getState().load({});
    await h.store.getState().load({}, "refresh");

    expect(h.store.getState().projects[0]?.name).toBe("Authorized");
    expect(h.store.getState().refreshError).toBe("refresh failed");
    expect(h.store.getState().error).toBeNull();
  });

  test("reset clears every authorized row before a different user can load", async () => {
    const h = harness();
    await h.store.getState().load({});

    h.store.getState().reset();

    expect(h.store.getState().projects).toEqual([]);
    expect(h.store.getState().activeProjectId).toBeNull();
    expect(h.store.getState().searchMatches).toEqual([]);
    expect(h.store.getState().refreshError).toBeNull();
  });

  test("reset prevents failed renames from restoring the previous user's rows", async () => {
    let rejectProject!: (reason: Error) => void;
    let rejectChat!: (reason: Error) => void;
    const h = harness({
      listSidebarNavigation: mock(async () =>
        projectsPage([project(PROJECT_ID, "Initial", [chat(CHAT_ID)])], null, false),
      ),
      updateProjectName: mock(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectProject = reject;
          }),
      ),
      updateChatTitle: mock(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectChat = reject;
          }),
      ),
    });
    await h.store.getState().load({});

    const projectRename = h.store
      .getState()
      .renameProject(PROJECT_ID, "Renamed")
      .catch(() => undefined);
    const chatRename = h.store
      .getState()
      .renameChat(CHAT_ID, "Renamed chat")
      .catch(() => undefined);
    h.store.getState().reset();
    rejectProject(new Error("project rename failed"));
    rejectChat(new Error("chat rename failed"));
    await Promise.all([projectRename, chatRename]);

    expect(h.store.getState().projects).toEqual([]);
  });

  test("cancels a superseded server search and keeps only the latest result", async () => {
    let firstSignal: AbortSignal | undefined;
    let resolveFirst!: (value: SidebarNavigationSearchPage) => void;
    const search = mock(({ query, signal }: { query: string; signal?: AbortSignal }) => {
      if (query === "first") {
        firstSignal = signal;
        return new Promise<SidebarNavigationSearchPage>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        matches: [
          {
            kind: "project" as const,
            id: OTHER_PROJECT_ID,
            projectId: OTHER_PROJECT_ID,
            label: "Second",
            activityAt: "2026-07-27T12:00:00.000Z",
          },
        ],
        nextCursor: null,
        hasMore: false,
      });
    });
    const h = harness({ searchSidebarNavigation: search });

    const first = h.store.getState().search("first");
    const second = h.store.getState().search("second");
    expect(firstSignal?.aborted).toBe(true);
    await second;
    resolveFirst({ matches: [], nextCursor: null, hasMore: false });
    await first;

    expect(h.store.getState().searchMatches.map((match) => match.label)).toEqual(["Second"]);
  });

  test("merges a bounded chat page without duplicates and caches it for show fewer", async () => {
    const h = harness({
      listSidebarProjectChats: mock(async () => ({
        projectId: PROJECT_ID,
        chats: [
          {
            id: "55555555-5555-4555-8555-555555555555",
            projectId: PROJECT_ID,
            title: "Older",
            status: "completed",
            activityAt: "2026-07-26T12:00:00.000Z",
            provider: null,
            sessionStatus: null,
          },
        ],
        nextCursor: null,
        hasMore: false,
      })),
    });
    await h.store.getState().load({});

    await h.store.getState().showMoreChats(PROJECT_ID, null);
    expect(h.store.getState().expandedHistoryProjectIds).toEqual([PROJECT_ID]);
    expect(h.store.getState().projects[0]?.chats.map((chat) => chat.title)).toEqual(["Older"]);

    h.store.getState().showFewerChats(PROJECT_ID);
    expect(h.store.getState().expandedHistoryProjectIds).toEqual([]);
    expect(h.store.getState().projects[0]?.chats.map((chat) => chat.title)).toEqual(["Older"]);
  });

  test("rebuilds loaded project and chat depth from fresh cursors in one refresh", async () => {
    let listCall = 0;
    const list = mock(async ({ cursor }: { cursor?: string | null }) => {
      listCall += 1;
      if (listCall === 1) {
        return projectsPage(
          [project(PROJECT_ID, "Initial", [chat(CHAT_ID, PROJECT_ID, "running")], "old-chat-cursor", true)],
          "old-project-cursor",
          true,
        );
      }
      if (listCall === 2) {
        expect(cursor).toBe("old-project-cursor");
        return projectsPage([project(OTHER_PROJECT_ID, "Second page")], null, false);
      }
      if (listCall === 3) {
        expect(cursor).toBeNull();
        return projectsPage(
          [project(PROJECT_ID, "Fresh", [chat(CHAT_ID, PROJECT_ID, "completed")], "fresh-chat-cursor", true)],
          "fresh-project-cursor",
          true,
        );
      }
      expect(cursor).toBe("fresh-project-cursor");
      return projectsPage([project(OTHER_PROJECT_ID, "Second page fresh")], null, false);
    });
    const chats = mock(async ({ cursor }: { cursor?: string | null }) => {
      expect(cursor).toBe(listCall < 3 ? "old-chat-cursor" : "fresh-chat-cursor");
      return {
        projectId: PROJECT_ID,
        chats: [chat(OLDER_CHAT_ID)],
        nextCursor: null,
        hasMore: false,
      };
    });
    const h = harness({ listSidebarNavigation: list, listSidebarProjectChats: chats });

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().loadMoreProjects({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(h.store.getState().projects.map((candidate) => candidate.name)).toEqual(["Fresh", "Second page fresh"]);
    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([CHAT_ID, OLDER_CHAT_ID]);
    expect(h.store.getState().projects[0]?.chats[0]?.status).toBe("completed");
    expect(h.store.getState().expandedHistoryProjectIds).toEqual([PROJECT_ID]);
    expect(Object.keys(h.store.getState().projectPaging)).toEqual([PROJECT_ID]);
    expect(h.store.getState().nextProjectCursor).toBeNull();
    expect(h.store.getState().hasMoreProjects).toBe(false);
  });

  test("rebuilds chat depth for a currently expanded project before view more is used", async () => {
    let listCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) {
          return projectsPage(
            [project(PROJECT_ID, "Initial", [chat(CHAT_ID), chat(OLDER_CHAT_ID)], null, false)],
            null,
            false,
          );
        }
        return projectsPage(
          [project(PROJECT_ID, "Fresh", [chat(CHAT_ID, PROJECT_ID, "running")], "fresh-chat-cursor", true)],
          null,
          false,
        );
      }),
      listSidebarProjectChats: mock(async ({ cursor }) => {
        expect(cursor).toBe("fresh-chat-cursor");
        return {
          projectId: PROJECT_ID,
          chats: [chat(OLDER_CHAT_ID)],
          nextCursor: null,
          hasMore: false,
        };
      }),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([CHAT_ID, OLDER_CHAT_ID]);
    expect(h.store.getState().projects[0]?.chats[0]?.status).toBe("running");
  });

  test("removes projects and chats omitted from fresh paginated responses", async () => {
    let listCall = 0;
    const list = mock(async () => {
      listCall += 1;
      if (listCall === 1) {
        return projectsPage(
          [project(PROJECT_ID, "Initial", [chat(CHAT_ID)], "old-chat-cursor", true)],
          "old-project-cursor",
          true,
        );
      }
      if (listCall === 2) return projectsPage([project(OTHER_PROJECT_ID, "Removed later")], null, false);
      if (listCall === 3) {
        return projectsPage(
          [project(PROJECT_ID, "Fresh", [chat(CHAT_ID)], "fresh-chat-cursor", true)],
          "fresh-project-cursor",
          true,
        );
      }
      return projectsPage([project(REPLACEMENT_PROJECT_ID, "Replacement")], null, false);
    });
    let chatCall = 0;
    const chats = mock(async () => {
      chatCall += 1;
      return {
        projectId: PROJECT_ID,
        chats: [chat(chatCall === 1 ? OLDER_CHAT_ID : REPLACEMENT_CHAT_ID)],
        nextCursor: null,
        hasMore: false,
      };
    });
    const h = harness({ listSidebarNavigation: list, listSidebarProjectChats: chats });

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().loadMoreProjects({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(h.store.getState().projects.map((candidate) => candidate.id)).toEqual([PROJECT_ID, REPLACEMENT_PROJECT_ID]);
    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([
      CHAT_ID,
      REPLACEMENT_CHAT_ID,
    ]);
  });

  test("keeps the full previous cache when a refresh project page fails", async () => {
    let listCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        if (listCall === 2) return projectsPage([project(OTHER_PROJECT_ID, "Second")], null, false);
        if (listCall === 3) return page("Fresh first");
        throw new Error("fresh project page failed");
      }),
    });
    await h.store.getState().load({});
    await h.store.getState().loadMoreProjects({});
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    const before = h.store.getState();

    await h.store.getState().load({}, "refresh");

    expect(h.store.getState().projects).toEqual(before.projects);
    expect(h.store.getState().expandedHistoryProjectIds).toEqual(before.expandedHistoryProjectIds);
    expect(h.store.getState().projectPaging).toEqual(before.projectPaging);
    expect(h.store.getState().refreshError).toBe("fresh project page failed");
  });

  test("keeps the full previous cache when a refresh chat page fails", async () => {
    let listCall = 0;
    let chatCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) {
          return projectsPage([project(PROJECT_ID, "Initial", [chat(CHAT_ID)], "old-chat-cursor", true)], null, false);
        }
        return projectsPage([project(PROJECT_ID, "Fresh", [chat(CHAT_ID)], "fresh-chat-cursor", true)], null, false);
      }),
      listSidebarProjectChats: mock(async () => {
        chatCall += 1;
        if (chatCall === 1) {
          return {
            projectId: PROJECT_ID,
            chats: [chat(OLDER_CHAT_ID)],
            nextCursor: null,
            hasMore: false,
          };
        }
        throw new Error("fresh chat page failed");
      }),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    const before = h.store.getState();

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(h.store.getState().projects).toEqual(before.projects);
    expect(h.store.getState().expandedHistoryProjectIds).toEqual(before.expandedHistoryProjectIds);
    expect(h.store.getState().projectPaging).toEqual(before.projectPaging);
    expect(h.store.getState().refreshError).toBe("fresh chat page failed");
  });

  test("fails an atomic refresh when a project cursor repeats without progress", async () => {
    let listCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        if (listCall === 2) return projectsPage([project(OTHER_PROJECT_ID, "Second")], null, false);
        if (listCall === 3) return page("Fresh first");
        if (listCall === 4) return page("Fresh first repeated");
        throw new Error("unexpected extra project request");
      }),
    });
    await h.store.getState().load({});
    await h.store.getState().loadMoreProjects({});
    const before = h.store.getState().projects;

    await h.store.getState().load({}, "refresh");

    expect(listCall).toBe(4);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar project pagination did not advance");
  });

  test("fails an atomic refresh when a chat cursor repeats without progress", async () => {
    let listCall = 0;
    let chatCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        return projectsPage(
          [
            project(
              PROJECT_ID,
              listCall === 1 ? "Initial" : "Fresh",
              [chat(CHAT_ID)],
              listCall === 1 ? "old-chat-cursor" : "fresh-chat-cursor",
              true,
            ),
          ],
          null,
          false,
        );
      }),
      listSidebarProjectChats: mock(async () => {
        chatCall += 1;
        if (chatCall === 1) {
          return {
            projectId: PROJECT_ID,
            chats: [chat(OLDER_CHAT_ID)],
            nextCursor: null,
            hasMore: false,
          };
        }
        if (chatCall === 2) {
          return {
            projectId: PROJECT_ID,
            chats: [chat(CHAT_ID)],
            nextCursor: "fresh-chat-cursor",
            hasMore: true,
          };
        }
        throw new Error("unexpected extra chat request");
      }),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    const before = h.store.getState().projects;

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(chatCall).toBe(2);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar chat pagination did not advance");
  });

  test("fails an atomic project refresh when cursors cycle from A to B to A", async () => {
    let listCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        if (listCall === 2) {
          return projectsPage([project(OTHER_PROJECT_ID, "Second")], "old-project-cursor-2", true);
        }
        if (listCall === 3) return projectsPage([project(REPLACEMENT_PROJECT_ID, "Third")], null, false);
        if (listCall === 4) return projectsPage([project(PROJECT_ID, "Fresh")], "cursor-A", true);
        if (listCall === 5) return projectsPage([project(PROJECT_ID, "Fresh A")], "cursor-B", true);
        if (listCall === 6) return projectsPage([project(PROJECT_ID, "Fresh B")], "cursor-A", true);
        throw new Error("unexpected project cycle request");
      }),
    });
    await h.store.getState().load({});
    await h.store.getState().loadMoreProjects({});
    await h.store.getState().loadMoreProjects({});
    const before = h.store.getState().projects;

    await h.store.getState().load({}, "refresh");

    expect(listCall).toBe(6);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar project pagination cursor cycled");
  });

  test("bounds an atomic project refresh when unique empty cursors never add rows", async () => {
    let listCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        if (listCall === 2) return projectsPage([project(OTHER_PROJECT_ID, "Second")], null, false);
        if (listCall === 3) return projectsPage([project(PROJECT_ID, "Fresh")], "empty-1", true);
        if (listCall === 4) return projectsPage([], "empty-2", true);
        if (listCall === 5) return projectsPage([], "empty-3", true);
        throw new Error("unexpected project budget request");
      }),
    });
    await h.store.getState().load({});
    await h.store.getState().loadMoreProjects({});
    const before = h.store.getState().projects;

    await h.store.getState().load({}, "refresh");

    expect(listCall).toBe(5);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar project pagination exceeded refresh budget");
  });

  test("keeps project refresh atomic when remaining depth has more rows but no cursor", async () => {
    let listCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        if (listCall === 2) return projectsPage([project(OTHER_PROJECT_ID, "Second")], null, false);
        return projectsPage([project(PROJECT_ID, "Malformed fresh page")], null, true);
      }),
    });
    await h.store.getState().load({});
    await h.store.getState().loadMoreProjects({});
    const before = h.store.getState().projects;

    await h.store.getState().load({}, "refresh");

    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar project pagination reported more rows without a cursor");
  });

  test("fails an atomic chat refresh when cursors cycle from A to B to A", async () => {
    let listCall = 0;
    let chatCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        return projectsPage(
          [
            project(
              PROJECT_ID,
              listCall === 1 ? "Initial" : "Fresh",
              [chat(CHAT_ID)],
              listCall === 1 ? "old-chat-1" : "cursor-A",
              true,
            ),
          ],
          null,
          false,
        );
      }),
      listSidebarProjectChats: mock(async () => {
        chatCall += 1;
        if (chatCall === 1) {
          return {
            projectId: PROJECT_ID,
            chats: [chat(OLDER_CHAT_ID)],
            nextCursor: "old-chat-2",
            hasMore: true,
          };
        }
        if (chatCall === 2) {
          return {
            projectId: PROJECT_ID,
            chats: [chat(REPLACEMENT_CHAT_ID)],
            nextCursor: null,
            hasMore: false,
          };
        }
        if (chatCall === 3) {
          return { projectId: PROJECT_ID, chats: [chat(CHAT_ID)], nextCursor: "cursor-B", hasMore: true };
        }
        if (chatCall === 4) {
          return { projectId: PROJECT_ID, chats: [chat(CHAT_ID)], nextCursor: "cursor-A", hasMore: true };
        }
        throw new Error("unexpected chat cycle request");
      }),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    const before = h.store.getState().projects;

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(chatCall).toBe(4);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar chat pagination cursor cycled");
  });

  test("bounds an atomic chat refresh when unique empty cursors never add rows", async () => {
    let listCall = 0;
    let chatCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        return projectsPage(
          [
            project(
              PROJECT_ID,
              listCall === 1 ? "Initial" : "Fresh",
              [chat(CHAT_ID)],
              listCall === 1 ? "old-chat-cursor" : "empty-1",
              true,
            ),
          ],
          null,
          false,
        );
      }),
      listSidebarProjectChats: mock(async () => {
        chatCall += 1;
        if (chatCall === 1) {
          return {
            projectId: PROJECT_ID,
            chats: [chat(OLDER_CHAT_ID)],
            nextCursor: null,
            hasMore: false,
          };
        }
        if (chatCall === 2) {
          return { projectId: PROJECT_ID, chats: [], nextCursor: "empty-2", hasMore: true };
        }
        if (chatCall === 3) {
          return { projectId: PROJECT_ID, chats: [], nextCursor: "empty-3", hasMore: true };
        }
        throw new Error("unexpected chat budget request");
      }),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    const before = h.store.getState().projects;

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(chatCall).toBe(3);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar chat pagination exceeded refresh budget");
  });

  test("keeps chat refresh atomic when remaining depth has more rows but no cursor", async () => {
    let listCall = 0;
    let chatCall = 0;
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        return projectsPage(
          [
            project(
              PROJECT_ID,
              listCall === 1 ? "Initial" : "Malformed fresh page",
              [chat(CHAT_ID)],
              listCall === 1 ? "old-chat-cursor" : null,
              true,
            ),
          ],
          null,
          false,
        );
      }),
      listSidebarProjectChats: mock(async () => {
        chatCall += 1;
        return {
          projectId: PROJECT_ID,
          chats: [chat(OLDER_CHAT_ID)],
          nextCursor: null,
          hasMore: false,
        };
      }),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    const before = h.store.getState().projects;

    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");

    expect(chatCall).toBe(1);
    expect(h.store.getState().projects).toEqual(before);
    expect(h.store.getState().refreshError).toBe("Sidebar chat pagination reported more rows without a cursor");
  });

  test("reset prevents an in-flight refresh from restoring cleared state", async () => {
    let resolveRefresh!: (value: SidebarNavigationPage) => void;
    const h = harness({
      listSidebarNavigation: mock(async ({ signal }: { signal?: AbortSignal }) => {
        if (!signal) return page("Initial");
        if (h.store.getState().projects.length === 0) return page("Initial");
        return new Promise<SidebarNavigationPage>((resolve) => {
          resolveRefresh = resolve;
        });
      }),
    });
    await h.store.getState().load({});

    const refresh = h.store.getState().load({}, "refresh");
    h.store.getState().reset();
    resolveRefresh(page("Should stay cleared"));
    await refresh;

    expect(h.store.getState().projects).toEqual([]);
    expect(h.store.getState().projectPaging).toEqual({});
    expect(h.store.getState().expandedHistoryProjectIds).toEqual([]);
  });

  test("a foreground chat-page request supersedes an in-flight background refresh", async () => {
    let listCall = 0;
    let refreshSignal: AbortSignal | undefined;
    let resolveRefresh!: (value: SidebarNavigationPage) => void;
    const h = harness({
      listSidebarNavigation: mock(async ({ signal }: { signal?: AbortSignal }) => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        refreshSignal = signal;
        return new Promise<SidebarNavigationPage>((resolve) => {
          resolveRefresh = resolve;
        });
      }),
      listSidebarProjectChats: mock(async () => ({
        projectId: PROJECT_ID,
        chats: [chat(OLDER_CHAT_ID)],
        nextCursor: null,
        hasMore: false,
      })),
    });
    await h.store.getState().load({});

    const refresh = h.store.getState().load({}, "refresh");
    const showMore = h.store.getState().showMoreChats(PROJECT_ID, null);
    expect(refreshSignal?.aborted).toBe(true);
    await showMore;
    resolveRefresh(page("Stale refresh"));
    await refresh;

    expect(h.store.getState().projects[0]?.name).toBe("Initial");
    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([OLDER_CHAT_ID]);
    expect(h.store.getState().refreshing).toBe(false);
  });

  test("a background refresh yields to an already pending foreground chat page", async () => {
    let resolveChats!: (value: SidebarNavigationChatsPage) => void;
    const h = harness({
      listSidebarProjectChats: mock(
        () =>
          new Promise<SidebarNavigationChatsPage>((resolve) => {
            resolveChats = resolve;
          }),
      ),
    });
    await h.store.getState().load({});

    const showMore = h.store.getState().showMoreChats(PROJECT_ID, null);
    await h.store.getState().load({}, "refresh");
    expect(h.api.listSidebarNavigation).toHaveBeenCalledTimes(1);
    resolveChats({
      projectId: PROJECT_ID,
      chats: [chat(OLDER_CHAT_ID)],
      nextCursor: null,
      hasMore: false,
    });
    await showMore;

    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([OLDER_CHAT_ID]);
  });

  test("a live show-fewer action wins over the expansion snapshot of a deferred refresh", async () => {
    let listCall = 0;
    const refreshRequest = deferred<SidebarNavigationPage>();
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        return refreshRequest.promise;
      }),
    });
    await h.store.getState().load({});
    await h.store.getState().showMoreChats(PROJECT_ID, null);

    const refresh = h.store.getState().load({}, "refresh");
    h.store.getState().showFewerChats(PROJECT_ID);
    refreshRequest.resolve(page("Fresh"));
    await refresh;

    expect(h.store.getState().projects[0]?.name).toBe("Fresh");
    expect(h.store.getState().expandedHistoryProjectIds).toEqual([]);
  });

  test("foreground project and chat pagination complete independently", async () => {
    let listCall = 0;
    let projectPageSignal: AbortSignal | undefined;
    const projectPageRequest = deferred<SidebarNavigationPage>();
    const chatPageRequest = deferred<SidebarNavigationChatsPage>();
    const h = harness({
      listSidebarNavigation: mock(async ({ signal }: { signal?: AbortSignal }) => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        projectPageSignal = signal;
        return projectPageRequest.promise;
      }),
      listSidebarProjectChats: mock(() => chatPageRequest.promise),
    });
    await h.store.getState().load({});

    const loadMore = h.store.getState().loadMoreProjects({});
    const showMore = h.store.getState().showMoreChats(PROJECT_ID, null);
    expect(projectPageSignal?.aborted).toBe(false);
    chatPageRequest.resolve({
      projectId: PROJECT_ID,
      chats: [chat(OLDER_CHAT_ID)],
      nextCursor: null,
      hasMore: false,
    });
    projectPageRequest.resolve(projectsPage([project(OTHER_PROJECT_ID, "Second")], null, false));
    await Promise.all([loadMore, showMore]);

    expect(h.store.getState().projects.map((candidate) => candidate.id)).toEqual([PROJECT_ID, OTHER_PROJECT_ID]);
    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([OLDER_CHAT_ID]);
  });

  test("an overlapping project page preserves a pending optimistic project name", async () => {
    let listCall = 0;
    const renameRequest = deferred<void>();
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        return projectsPage(
          [project(PROJECT_ID, "Stale server name"), project(OTHER_PROJECT_ID, "Second")],
          null,
          false,
        );
      }),
      updateProjectName: mock(() => renameRequest.promise),
    });
    await h.store.getState().load({});

    const rename = h.store.getState().renameProject(PROJECT_ID, "Optimistic");
    await h.store.getState().loadMoreProjects({});

    expect(h.store.getState().projects[0]?.name).toBe("Optimistic");
    expect(h.store.getState().projects.map((candidate) => candidate.id)).toEqual([PROJECT_ID, OTHER_PROJECT_ID]);
    renameRequest.resolve();
    await rename;
  });

  test("an overlapping chat page preserves a pending optimistic chat title", async () => {
    const renameRequest = deferred<void>();
    const h = harness({
      listSidebarNavigation: mock(async () =>
        projectsPage([project(PROJECT_ID, "Initial", [chat(CHAT_ID)], "chat-cursor", true)], null, false),
      ),
      listSidebarProjectChats: mock(async () => ({
        projectId: PROJECT_ID,
        chats: [{ ...chat(CHAT_ID), title: "Stale server title" }, chat(OLDER_CHAT_ID)],
        nextCursor: null,
        hasMore: false,
      })),
      updateChatTitle: mock(() => renameRequest.promise),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });

    const rename = h.store.getState().renameChat(CHAT_ID, "Optimistic");
    await h.store.getState().showMoreChats(PROJECT_ID, null);

    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([CHAT_ID, OLDER_CHAT_ID]);
    expect(h.store.getState().projects[0]?.chats[0]?.title).toBe("Optimistic");
    renameRequest.resolve();
    await rename;
  });

  test("a project rename supersedes only a background refresh and keeps its optimistic success", async () => {
    let listCall = 0;
    let refreshSignal: AbortSignal | undefined;
    const refreshRequest = deferred<SidebarNavigationPage>();
    const h = harness({
      listSidebarNavigation: mock(async ({ signal }: { signal?: AbortSignal }) => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        refreshSignal = signal;
        return refreshRequest.promise;
      }),
    });
    await h.store.getState().load({});

    const refresh = h.store.getState().load({}, "refresh");
    await h.store.getState().renameProject(PROJECT_ID, "Renamed");
    expect(refreshSignal?.aborted).toBe(true);
    refreshRequest.resolve(page("Stale refresh"));
    await refresh;

    expect(h.store.getState().projects[0]?.name).toBe("Renamed");
    expect(h.store.getState().refreshing).toBe(false);
  });

  test("a pending chat rename blocks refresh and its targeted rollback preserves chat pagination", async () => {
    const renameRequest = deferred<void>();
    const h = harness({
      listSidebarNavigation: mock(async () =>
        projectsPage([project(PROJECT_ID, "Initial", [chat(CHAT_ID)], "chat-cursor", true)], null, false),
      ),
      listSidebarProjectChats: mock(async () => ({
        projectId: PROJECT_ID,
        chats: [chat(OLDER_CHAT_ID)],
        nextCursor: null,
        hasMore: false,
      })),
      updateChatTitle: mock(() => renameRequest.promise),
    });
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] });

    const rename = h.store
      .getState()
      .renameChat(CHAT_ID, "Optimistic")
      .catch(() => undefined);
    await h.store.getState().load({ expandedProjectIds: [PROJECT_ID] }, "refresh");
    await h.store.getState().showMoreChats(PROJECT_ID, null);
    renameRequest.reject(new Error("rename failed"));
    await rename;

    expect(h.api.listSidebarNavigation).toHaveBeenCalledTimes(1);
    expect(h.store.getState().projects[0]?.chats.map((candidate) => candidate.id)).toEqual([CHAT_ID, OLDER_CHAT_ID]);
    expect(h.store.getState().projects[0]?.chats[0]?.title).toBe("Recent");
  });

  test("a failed project rename rolls back only its name after foreground project pagination", async () => {
    let listCall = 0;
    const renameRequest = deferred<void>();
    const h = harness({
      listSidebarNavigation: mock(async () => {
        listCall += 1;
        if (listCall === 1) return page("Initial");
        return projectsPage([project(OTHER_PROJECT_ID, "Second")], null, false);
      }),
      updateProjectName: mock(() => renameRequest.promise),
    });
    await h.store.getState().load({});

    const rename = h.store
      .getState()
      .renameProject(PROJECT_ID, "Optimistic")
      .catch(() => undefined);
    await h.store.getState().loadMoreProjects({});
    await h.store.getState().load({}, "refresh");
    renameRequest.reject(new Error("rename failed"));
    await rename;

    expect(h.api.listSidebarNavigation).toHaveBeenCalledTimes(2);
    expect(h.store.getState().projects.map((candidate) => candidate.id)).toEqual([PROJECT_ID, OTHER_PROJECT_ID]);
    expect(h.store.getState().projects[0]?.name).toBe("Initial");
  });

  test("reset prevents a pending chat page from repopulating paging state", async () => {
    let resolveChats!: (value: SidebarNavigationChatsPage) => void;
    const h = harness({
      listSidebarProjectChats: mock(
        () =>
          new Promise<SidebarNavigationChatsPage>((resolve) => {
            resolveChats = resolve;
          }),
      ),
    });
    await h.store.getState().load({});

    const showMore = h.store.getState().showMoreChats(PROJECT_ID, null);
    h.store.getState().reset();
    resolveChats({
      projectId: PROJECT_ID,
      chats: [chat(OLDER_CHAT_ID)],
      nextCursor: null,
      hasMore: false,
    });
    await showMore;

    expect(h.store.getState().projects).toEqual([]);
    expect(h.store.getState().projectPaging).toEqual({});
  });

  test("removeProject invalidates an in-flight refresh and pagination so deferred responses cannot reinsert a deleted project", async () => {
    let listCall = 0;
    let refreshSignal: AbortSignal | undefined;
    let paginationSignal: AbortSignal | undefined;
    const refreshRequest = deferred<SidebarNavigationPage>();
    const paginationRequest = deferred<SidebarNavigationPage>();
    const h = harness({
      listSidebarNavigation: mock(async ({ cursor, signal }: { cursor?: string | null; signal?: AbortSignal }) => {
        listCall += 1;
        if (listCall === 1) {
          return projectsPage(
            [project(PROJECT_ID, "Deleted"), project(OTHER_PROJECT_ID, "Surviving")],
            "cursor-1",
            true,
          );
        }
        if (!cursor) {
          refreshSignal = signal;
          return refreshRequest.promise;
        }
        paginationSignal = signal;
        return paginationRequest.promise;
      }),
    });
    await h.store.getState().load({});

    const refresh = h.store.getState().load({}, "refresh");
    h.store.getState().removeProject(PROJECT_ID);
    expect(refreshSignal?.aborted).toBe(true);
    expect(h.store.getState().refreshing).toBe(false);
    refreshRequest.resolve(
      projectsPage([project(PROJECT_ID, "Deleted"), project(OTHER_PROJECT_ID, "Surviving")], "cursor-1", true),
    );
    await refresh;
    expect(h.store.getState().projects.map((candidate) => candidate.id)).toEqual([OTHER_PROJECT_ID]);

    const loadMore = h.store.getState().loadMoreProjects({});
    h.store.getState().removeProject(OTHER_PROJECT_ID);
    expect(paginationSignal?.aborted).toBe(true);
    expect(h.store.getState().refreshing).toBe(false);
    paginationRequest.resolve(
      projectsPage([project(OTHER_PROJECT_ID, "Surviving"), project(REPLACEMENT_PROJECT_ID, "Next")], null, false),
    );
    await loadMore;
    expect(h.store.getState().projects).toEqual([]);
  });
});
