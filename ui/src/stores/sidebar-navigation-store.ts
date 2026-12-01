import * as v from "valibot";
import { create, type StateCreator } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { updateProject } from "../api/projects";
import {
  type ListSidebarNavigationParams,
  listSidebarNavigation,
  listSidebarProjectChats,
  type SidebarNavigationChat,
  type SidebarNavigationChatsPage,
  type SidebarNavigationPage,
  type SidebarNavigationProject,
  type SidebarNavigationSearchMatch,
  type SidebarNavigationSearchPage,
  searchSidebarNavigation,
} from "../api/sidebar-navigation";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { renameTaskTitle } from "../lib/task-rename";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

const EMPTY_PROJECTS: SidebarNavigationProject[] = [];
const EMPTY_MATCHES: SidebarNavigationSearchMatch[] = [];
const EMPTY_IDS: string[] = [];
const SIDEBAR_NAVIGATION_STORE_VERSION = 1;

const PersistedSidebarNavigationStoreSchema = v.object({
  projects: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      chats: v.array(
        v.object({
          id: v.string(),
          projectId: v.string(),
          title: v.nullable(v.string()),
          status: v.string(),
          activityAt: v.string(),
        }),
      ),
    }),
  ),
  activeProjectId: v.nullable(v.string()),
});

export interface SidebarNavigationApi {
  listSidebarNavigation: (params?: ListSidebarNavigationParams) => Promise<SidebarNavigationPage>;
  searchSidebarNavigation: (params: {
    query: string;
    cursor?: string | null;
    signal?: AbortSignal;
  }) => Promise<SidebarNavigationSearchPage>;
  listSidebarProjectChats: (params: {
    projectId: string;
    cursor?: string | null;
    activeTaskId?: string | null;
    signal?: AbortSignal;
  }) => Promise<SidebarNavigationChatsPage>;
  updateProjectName: (projectId: string, name: string) => Promise<void>;
  updateChatTitle: (chatId: string, title: string) => Promise<void>;
}

interface SidebarProjectPagingState {
  loading: boolean;
  error: string | null;
}

interface PendingTextRename {
  operation: number;
  value: string;
}

type SidebarListOperation = "initial" | "refresh" | "load-more";

interface SidebarNavigationState {
  projects: SidebarNavigationProject[];
  activeProjectId: string | null;
  nextProjectCursor: string | null;
  hasMoreProjects: boolean;
  initialLoading: boolean;
  refreshing: boolean;
  error: string | null;
  refreshError: string | null;
  projectPaging: Record<string, SidebarProjectPagingState>;
  expandedHistoryProjectIds: string[];
  searchQuery: string;
  searchMatches: SidebarNavigationSearchMatch[];
  searchNextCursor: string | null;
  searchHasMore: boolean;
  searchLoading: boolean;
  searchError: string | null;
  load: (params: Omit<ListSidebarNavigationParams, "signal">, mode?: "initial" | "refresh") => Promise<void>;
  loadMoreProjects: (params: Omit<ListSidebarNavigationParams, "signal" | "cursor">) => Promise<void>;
  search: (query: string, append?: boolean) => Promise<void>;
  clearSearch: () => void;
  showMoreChats: (projectId: string, activeTaskId: string | null) => Promise<void>;
  showFewerChats: (projectId: string) => void;
  renameProject: (projectId: string, name: string) => Promise<void>;
  removeProject: (projectId: string) => void;
  renameChat: (chatId: string, title: string) => Promise<void>;
  reset: () => void;
}

function mergePersistedSidebarNavigationStore(
  persistedState: unknown,
  currentState: SidebarNavigationState,
): SidebarNavigationState {
  if (!v.safeParse(PersistedSidebarNavigationStoreSchema, persistedState).success) {
    return { ...currentState, projects: EMPTY_PROJECTS, activeProjectId: null };
  }
  const persisted = persistedState as Pick<SidebarNavigationState, "projects" | "activeProjectId">;
  return { ...currentState, projects: persisted.projects, activeProjectId: persisted.activeProjectId };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mergeUniqueChats(
  current: readonly SidebarNavigationChat[],
  incoming: readonly SidebarNavigationChat[],
): SidebarNavigationChat[] {
  const byId = new Map(current.map((chat) => [chat.id, chat]));
  for (const chat of incoming) byId.set(chat.id, chat);
  return [...byId.values()];
}

function mergeUniqueProjects(
  current: readonly SidebarNavigationProject[],
  incoming: readonly SidebarNavigationProject[],
): SidebarNavigationProject[] {
  const byId = new Map(current.map((project) => [project.id, project]));
  for (const project of incoming) byId.set(project.id, project);
  return [...byId.values()];
}

function overlayPendingChatTitles(
  chats: readonly SidebarNavigationChat[],
  pendingChatRenames: ReadonlyMap<string, PendingTextRename>,
): SidebarNavigationChat[] {
  return chats.map((chat) => {
    const pending = pendingChatRenames.get(chat.id);
    return pending ? { ...chat, title: pending.value } : chat;
  });
}

function overlayPendingRenames(
  projects: readonly SidebarNavigationProject[],
  pendingProjectRenames: ReadonlyMap<string, PendingTextRename>,
  pendingChatRenames: ReadonlyMap<string, PendingTextRename>,
): SidebarNavigationProject[] {
  return projects.map((project) => {
    const pending = pendingProjectRenames.get(project.id);
    return {
      ...project,
      ...(pending ? { name: pending.value } : {}),
      chats: overlayPendingChatTitles(project.chats, pendingChatRenames),
    };
  });
}

const defaultSidebarNavigationApi: SidebarNavigationApi = {
  listSidebarNavigation,
  searchSidebarNavigation,
  listSidebarProjectChats,
  updateProjectName: async (projectId, name) => {
    await updateProject(projectId, { name });
  },
  updateChatTitle: renameTaskTitle,
};

function createSidebarNavigationState(api: SidebarNavigationApi): StateCreator<SidebarNavigationState> {
  let listController: AbortController | null = null;
  let searchController: AbortController | null = null;
  let listSequence = 0;
  let searchSequence = 0;
  let generation = 0;
  let renameSequence = 0;
  let listOperation: SidebarListOperation | null = null;
  const chatControllers = new Map<string, AbortController>();
  const pendingProjectRenames = new Map<string, PendingTextRename>();
  const pendingChatRenames = new Map<string, PendingTextRename>();
  const cancelBackgroundRefresh = () => {
    if (listOperation !== "refresh" || !listController) return false;
    listController.abort();
    listController = null;
    listOperation = null;
    listSequence += 1;
    return true;
  };

  return (set, get) => ({
    projects: EMPTY_PROJECTS,
    activeProjectId: null,
    nextProjectCursor: null,
    hasMoreProjects: false,
    initialLoading: false,
    refreshing: false,
    error: null,
    refreshError: null,
    projectPaging: {},
    expandedHistoryProjectIds: EMPTY_IDS,
    searchQuery: "",
    searchMatches: EMPTY_MATCHES,
    searchNextCursor: null,
    searchHasMore: false,
    searchLoading: false,
    searchError: null,

    load: async (params, mode = "initial") => {
      if (
        mode === "refresh" &&
        (chatControllers.size > 0 ||
          (listOperation !== null && listOperation !== "refresh") ||
          pendingProjectRenames.size > 0 ||
          pendingChatRenames.size > 0)
      )
        return;
      if (mode === "initial") {
        for (const chatController of chatControllers.values()) chatController.abort();
        chatControllers.clear();
      }
      listController?.abort();
      const controller = new AbortController();
      listController = controller;
      listOperation = mode;
      const sequence = ++listSequence;
      const operationGeneration = generation;
      const snapshot = get();
      const stale = snapshot.projects.length > 0;
      const loadedProjectCount = snapshot.projects.length;
      const expandedHistoryProjectIds = [...snapshot.expandedHistoryProjectIds];
      const projectPaging = { ...snapshot.projectPaging };
      const paginatedChatProjectIds = new Set([
        ...(params.expandedProjectIds ?? []),
        ...expandedHistoryProjectIds,
        ...Object.keys(projectPaging),
      ]);
      const loadedChatCounts = new Map(
        snapshot.projects
          .filter((project) => paginatedChatProjectIds.has(project.id))
          .map((project) => [project.id, project.chats.length]),
      );
      const isCurrent = () =>
        !controller.signal.aborted && sequence === listSequence && operationGeneration === generation;
      set({
        initialLoading: mode === "initial" && !stale,
        refreshing: mode === "refresh" || stale,
        ...(mode === "refresh" || stale ? { refreshError: null } : { error: null }),
      });
      try {
        const firstPage = await api.listSidebarNavigation({
          ...params,
          cursor: null,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (mode === "initial") {
          set({
            projects: firstPage.projects,
            activeProjectId: firstPage.activeProjectId,
            nextProjectCursor: firstPage.nextCursor,
            hasMoreProjects: firstPage.hasMore,
            initialLoading: false,
            refreshing: false,
            error: null,
            refreshError: null,
            expandedHistoryProjectIds: EMPTY_IDS,
            projectPaging: {},
          });
          return;
        }

        let refreshedProjects = firstPage.projects;
        let nextProjectCursor = firstPage.nextCursor;
        let hasMoreProjects = firstPage.hasMore;
        const visitedProjectCursors = new Set<string>();
        let remainingProjectPageBudget = loadedProjectCount;
        while (refreshedProjects.length < loadedProjectCount && hasMoreProjects && nextProjectCursor) {
          const requestedCursor = nextProjectCursor;
          if (visitedProjectCursors.has(requestedCursor)) {
            throw new Error("Sidebar project pagination cursor cycled");
          }
          if (remainingProjectPageBudget === 0) {
            throw new Error("Sidebar project pagination exceeded refresh budget");
          }
          visitedProjectCursors.add(requestedCursor);
          remainingProjectPageBudget -= 1;
          const projectCountBeforePage = refreshedProjects.length;
          const page = await api.listSidebarNavigation({
            ...params,
            cursor: requestedCursor,
            signal: controller.signal,
          });
          if (!isCurrent()) return;
          refreshedProjects = mergeUniqueProjects(refreshedProjects, page.projects);
          nextProjectCursor = page.nextCursor;
          hasMoreProjects = page.hasMore;
          if (
            hasMoreProjects &&
            nextProjectCursor === requestedCursor &&
            refreshedProjects.length === projectCountBeforePage
          ) {
            throw new Error("Sidebar project pagination did not advance");
          }
        }
        if (refreshedProjects.length < loadedProjectCount && hasMoreProjects && !nextProjectCursor) {
          throw new Error("Sidebar project pagination reported more rows without a cursor");
        }

        const embeddedProjectIds = new Set(params.expandedProjectIds ?? []);
        for (const [projectId, loadedChatCount] of loadedChatCounts) {
          const projectIndex = refreshedProjects.findIndex((project) => project.id === projectId);
          if (projectIndex < 0 || loadedChatCount === 0) continue;
          const refreshedProject = refreshedProjects[projectIndex];
          if (!refreshedProject) continue;

          let refreshedChats = refreshedProject.chats;
          let nextChatCursor = refreshedProject.chatsNextCursor;
          let hasMoreChats = refreshedProject.chatsHasMore;
          const visitedChatCursors = new Set<string>();
          let remainingChatPageBudget = loadedChatCount;
          if (!embeddedProjectIds.has(projectId)) {
            const firstChatPage = await api.listSidebarProjectChats({
              projectId,
              cursor: null,
              ...(params.activeTaskId === undefined ? {} : { activeTaskId: params.activeTaskId }),
              signal: controller.signal,
            });
            if (!isCurrent()) return;
            refreshedChats = firstChatPage.chats;
            nextChatCursor = firstChatPage.nextCursor;
            hasMoreChats = firstChatPage.hasMore;
          }

          while (refreshedChats.length < loadedChatCount && hasMoreChats && nextChatCursor) {
            const requestedCursor = nextChatCursor;
            if (visitedChatCursors.has(requestedCursor)) {
              throw new Error("Sidebar chat pagination cursor cycled");
            }
            if (remainingChatPageBudget === 0) {
              throw new Error("Sidebar chat pagination exceeded refresh budget");
            }
            visitedChatCursors.add(requestedCursor);
            remainingChatPageBudget -= 1;
            const chatCountBeforePage = refreshedChats.length;
            const page = await api.listSidebarProjectChats({
              projectId,
              cursor: requestedCursor,
              ...(params.activeTaskId === undefined ? {} : { activeTaskId: params.activeTaskId }),
              signal: controller.signal,
            });
            if (!isCurrent()) return;
            refreshedChats = mergeUniqueChats(refreshedChats, page.chats);
            nextChatCursor = page.nextCursor;
            hasMoreChats = page.hasMore;
            if (hasMoreChats && nextChatCursor === requestedCursor && refreshedChats.length === chatCountBeforePage) {
              throw new Error("Sidebar chat pagination did not advance");
            }
          }
          if (refreshedChats.length < loadedChatCount && hasMoreChats && !nextChatCursor) {
            throw new Error("Sidebar chat pagination reported more rows without a cursor");
          }
          refreshedProjects = refreshedProjects.map((project, index) =>
            index === projectIndex
              ? {
                  ...project,
                  chats: refreshedChats,
                  chatsNextCursor: nextChatCursor,
                  chatsHasMore: hasMoreChats,
                }
              : project,
          );
        }

        if (!isCurrent()) return;
        const survivingProjectIds = new Set(refreshedProjects.map((project) => project.id));
        set((state) => ({
          projects: refreshedProjects,
          activeProjectId: firstPage.activeProjectId,
          nextProjectCursor,
          hasMoreProjects,
          initialLoading: false,
          refreshing: false,
          error: null,
          refreshError: null,
          expandedHistoryProjectIds: state.expandedHistoryProjectIds.filter((id) => survivingProjectIds.has(id)),
          projectPaging: Object.fromEntries(
            Object.entries(state.projectPaging).filter(([id]) => survivingProjectIds.has(id)),
          ),
        }));
      } catch (error) {
        if (!isCurrent()) return;
        set(
          stale || mode === "refresh"
            ? { initialLoading: false, refreshing: false, refreshError: errorMessage(error) }
            : { initialLoading: false, refreshing: false, error: errorMessage(error) },
        );
      } finally {
        if (listController === controller) {
          listController = null;
          listOperation = null;
        }
      }
    },

    loadMoreProjects: async (params) => {
      const cursor = get().nextProjectCursor;
      if (!cursor || get().refreshing) return;
      listController?.abort();
      const controller = new AbortController();
      listController = controller;
      listOperation = "load-more";
      const sequence = ++listSequence;
      set({ refreshing: true, refreshError: null });
      try {
        const page = await api.listSidebarNavigation({ ...params, cursor, signal: controller.signal });
        if (controller.signal.aborted || sequence !== listSequence) return;
        set((state) => ({
          projects: mergeUniqueProjects(
            state.projects,
            overlayPendingRenames(page.projects, pendingProjectRenames, pendingChatRenames),
          ),
          nextProjectCursor: page.nextCursor,
          hasMoreProjects: page.hasMore,
          refreshing: false,
        }));
      } catch (error) {
        if (controller.signal.aborted || sequence !== listSequence) return;
        set({ refreshing: false, refreshError: errorMessage(error) });
      } finally {
        if (listController === controller) {
          listController = null;
          listOperation = null;
        }
      }
    },

    search: async (rawQuery, append = false) => {
      const query = rawQuery.trim();
      if (!query) {
        get().clearSearch();
        return;
      }
      searchController?.abort();
      const controller = new AbortController();
      searchController = controller;
      const sequence = ++searchSequence;
      const cursor = append && get().searchQuery === query ? get().searchNextCursor : null;
      set({
        searchQuery: query,
        searchLoading: true,
        searchError: null,
        ...(!append ? { searchMatches: EMPTY_MATCHES, searchNextCursor: null, searchHasMore: false } : {}),
      });
      try {
        const page = await api.searchSidebarNavigation({ query, cursor, signal: controller.signal });
        if (controller.signal.aborted || sequence !== searchSequence) return;
        set((state) => ({
          searchMatches: append ? mergeSearchMatches(state.searchMatches, page.matches) : page.matches,
          searchNextCursor: page.nextCursor,
          searchHasMore: page.hasMore,
          searchLoading: false,
        }));
      } catch (error) {
        if (controller.signal.aborted || sequence !== searchSequence) return;
        set({ searchLoading: false, searchError: errorMessage(error) });
      }
    },

    clearSearch: () => {
      searchController?.abort();
      searchSequence += 1;
      set({
        searchQuery: "",
        searchMatches: EMPTY_MATCHES,
        searchNextCursor: null,
        searchHasMore: false,
        searchLoading: false,
        searchError: null,
      });
    },

    showMoreChats: async (projectId, activeTaskId) => {
      if (cancelBackgroundRefresh()) {
        set({ initialLoading: false, refreshing: false });
      }
      set((state) => ({
        expandedHistoryProjectIds: state.expandedHistoryProjectIds.includes(projectId)
          ? state.expandedHistoryProjectIds
          : [...state.expandedHistoryProjectIds, projectId],
      }));
      const project = get().projects.find((candidate) => candidate.id === projectId);
      if (!project?.chatsHasMore || !project.chatsNextCursor) return;

      chatControllers.get(projectId)?.abort();
      const controller = new AbortController();
      chatControllers.set(projectId, controller);
      const operationGeneration = generation;
      set((state) => ({
        projectPaging: { ...state.projectPaging, [projectId]: { loading: true, error: null } },
      }));
      try {
        const page = await api.listSidebarProjectChats({
          projectId,
          cursor: project.chatsNextCursor,
          activeTaskId,
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          operationGeneration !== generation ||
          chatControllers.get(projectId) !== controller
        )
          return;
        set((state) => ({
          projects: state.projects.map((candidate) =>
            candidate.id === projectId
              ? {
                  ...candidate,
                  chats: mergeUniqueChats(candidate.chats, overlayPendingChatTitles(page.chats, pendingChatRenames)),
                  chatsNextCursor: page.nextCursor,
                  chatsHasMore: page.hasMore,
                }
              : candidate,
          ),
          projectPaging: { ...state.projectPaging, [projectId]: { loading: false, error: null } },
        }));
      } catch (error) {
        if (
          controller.signal.aborted ||
          operationGeneration !== generation ||
          chatControllers.get(projectId) !== controller
        )
          return;
        set((state) => ({
          projectPaging: {
            ...state.projectPaging,
            [projectId]: { loading: false, error: errorMessage(error) },
          },
        }));
      } finally {
        if (chatControllers.get(projectId) === controller) chatControllers.delete(projectId);
      }
    },

    showFewerChats: (projectId) =>
      set((state) => ({
        expandedHistoryProjectIds: state.expandedHistoryProjectIds.filter((id) => id !== projectId),
      })),

    renameProject: async (projectId, name) => {
      if (cancelBackgroundRefresh()) set({ initialLoading: false, refreshing: false });
      const previousProject = get().projects.find((project) => project.id === projectId);
      const operationGeneration = generation;
      const operation = ++renameSequence;
      pendingProjectRenames.set(projectId, { operation, value: name });
      set((state) => ({
        projects: state.projects.map((project) => (project.id === projectId ? { ...project, name } : project)),
      }));
      try {
        await api.updateProjectName(projectId, name);
      } catch (error) {
        if (
          previousProject &&
          operationGeneration === generation &&
          pendingProjectRenames.get(projectId)?.operation === operation
        ) {
          set((state) => ({
            projects: state.projects.map((project) =>
              project.id === projectId ? { ...project, name: previousProject.name } : project,
            ),
          }));
        }
        throw error;
      } finally {
        if (pendingProjectRenames.get(projectId)?.operation === operation) pendingProjectRenames.delete(projectId);
      }
    },

    removeProject: (projectId) => {
      listController?.abort();
      listController = null;
      listOperation = null;
      listSequence += 1;
      chatControllers.get(projectId)?.abort();
      chatControllers.delete(projectId);
      pendingProjectRenames.delete(projectId);
      set((state) => {
        const projectPaging = { ...state.projectPaging };
        delete projectPaging[projectId];
        return {
          projects: state.projects.filter((project) => project.id !== projectId),
          activeProjectId: state.activeProjectId === projectId ? null : state.activeProjectId,
          initialLoading: false,
          refreshing: false,
          expandedHistoryProjectIds: state.expandedHistoryProjectIds.filter((id) => id !== projectId),
          projectPaging,
        };
      });
    },

    renameChat: async (chatId, title) => {
      if (cancelBackgroundRefresh()) set({ initialLoading: false, refreshing: false });
      const previousChat = get()
        .projects.flatMap((project) => project.chats)
        .find((chat) => chat.id === chatId);
      const operationGeneration = generation;
      const operation = ++renameSequence;
      pendingChatRenames.set(chatId, { operation, value: title });
      set((state) => ({
        projects: state.projects.map((project) => ({
          ...project,
          chats: project.chats.map((chat) => (chat.id === chatId ? { ...chat, title } : chat)),
        })),
      }));
      try {
        await api.updateChatTitle(chatId, title);
      } catch (error) {
        if (
          previousChat &&
          operationGeneration === generation &&
          pendingChatRenames.get(chatId)?.operation === operation
        ) {
          set((state) => ({
            projects: state.projects.map((project) => ({
              ...project,
              chats: project.chats.map((chat) => (chat.id === chatId ? { ...chat, title: previousChat.title } : chat)),
            })),
          }));
        }
        throw error;
      } finally {
        if (pendingChatRenames.get(chatId)?.operation === operation) pendingChatRenames.delete(chatId);
      }
    },

    reset: () => {
      listController?.abort();
      searchController?.abort();
      for (const controller of chatControllers.values()) controller.abort();
      chatControllers.clear();
      listOperation = null;
      pendingProjectRenames.clear();
      pendingChatRenames.clear();
      listSequence += 1;
      searchSequence += 1;
      generation += 1;
      set({
        projects: EMPTY_PROJECTS,
        activeProjectId: null,
        nextProjectCursor: null,
        hasMoreProjects: false,
        initialLoading: false,
        refreshing: false,
        error: null,
        refreshError: null,
        projectPaging: {},
        expandedHistoryProjectIds: EMPTY_IDS,
        searchQuery: "",
        searchMatches: EMPTY_MATCHES,
        searchNextCursor: null,
        searchHasMore: false,
        searchLoading: false,
        searchError: null,
      });
    },
  });
}

export function createSidebarNavigationStore(api: SidebarNavigationApi = defaultSidebarNavigationApi) {
  return create<SidebarNavigationState>()(createSidebarNavigationState(api));
}

function mergeSearchMatches(
  current: readonly SidebarNavigationSearchMatch[],
  incoming: readonly SidebarNavigationSearchMatch[],
): SidebarNavigationSearchMatch[] {
  const byKey = new Map(current.map((match) => [`${match.kind}:${match.id}`, match]));
  for (const match of incoming) byKey.set(`${match.kind}:${match.id}`, match);
  return [...byKey.values()];
}

export const useSidebarNavigationStore = create<SidebarNavigationState>()(
  persist(createSidebarNavigationState(defaultSidebarNavigationApi), {
    name: STORAGE_KEYS.sidebarNavigation,
    storage: createJSONStorage(() => localStateStorage),
    version: SIDEBAR_NAVIGATION_STORE_VERSION,
    migrate: (persistedState, version) =>
      version === SIDEBAR_NAVIGATION_STORE_VERSION ? persistedState : { projects: [], activeProjectId: null },
    merge: mergePersistedSidebarNavigationStore,
    partialize: (state) => ({ projects: state.projects, activeProjectId: state.activeProjectId }),
  }),
);

registerAuthenticatedStateReset("sidebar-navigation-store", () => {
  useSidebarNavigationStore.getState().reset();
});
