/**
 * Project store — in-memory cache of the projects list + active selection.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas (bun test + @/* path alias
 * doesn't resolve reliably for anything zustand-store-adjacent).
 *
 * No SSE subscriber here — project mutations are REST round-trips. §4 #19
 * invariant: `RunLifecycleProvider` is the only SSE orchestrator.
 */

import * as v from "valibot";
import { create, type StateCreator } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  createProject as apiCreateProject,
  deleteProject as apiDeleteProject,
  listProjects as apiListProjects,
  updateProject as apiUpdateProject,
  type CreateProjectInput,
  type Project,
} from "../api/projects";
import { type ProjectListMutation, reconcileProjectList } from "../lib/reconcile-project-list";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { secureUuid } from "../utils/uuid";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import { useProjectFavoritesStore } from "./project-favorites-store";
import { useSidebarNavigationStore } from "./sidebar-navigation-store";
import { useTaskStore } from "./task-store";

const EMPTY_PROJECTS: Project[] = [];
const PROJECT_STORE_VERSION = 1;

const PersistedProjectStoreSchema = v.object({
  projects: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
    }),
  ),
});

function mergePersistedProjectStore(persistedState: unknown, currentState: ProjectStoreState): ProjectStoreState {
  if (!v.safeParse(PersistedProjectStoreSchema, persistedState).success) {
    return { ...currentState, projects: EMPTY_PROJECTS };
  }
  return { ...currentState, projects: (persistedState as Pick<ProjectStoreState, "projects">).projects };
}

/** Ticks once per distinct project-list request so older identities cannot overwrite newer state. */
let fetchProjectsSequence = 0;
/** Coalesces route-level callers so one project list is fetched per signed-in identity at a time. */
const fetchProjectsInFlight = new Map<string, Promise<void>>();

function projectFetchIdentity(): string {
  let authToken: string | null = null;
  let cachedUser: string | null = null;
  try {
    authToken = globalThis.localStorage?.getItem(STORAGE_KEYS.authToken) ?? null;
    cachedUser = globalThis.localStorage?.getItem(STORAGE_KEYS.cachedUser) ?? null;
  } catch {
    // Storage may be unavailable in privacy-restricted browser contexts.
  }
  return JSON.stringify([authToken, cachedUser]);
}

export interface ProjectStoreState {
  projects: Project[];
  activeProjectId: string | null;
  isLoading: boolean;
  hasFetched: boolean;
  error: string | null;
  /** Internal causal clock for list writes versus background GETs. */
  projectListMutationGeneration: number;
  /** Per-id writes kept until a causally newer list response acknowledges them. */
  projectListMutations: Record<string, ProjectListMutation>;
  /** Distinguishes a delete-owned active-id clear from a newer user selection. */
  activeProjectSelectionGeneration: number;
  /** Pending update chain per project, retained only until its newest request settles. */
  projectUpdateChains: Record<string, ProjectUpdateChain>;

  /** Hydrate from the server. Concurrent calls coalesce and the latest distinct request wins. */
  fetchProjects: () => Promise<void>;
  /** Create a project + optimistically prepend to the list. */
  createProject: (input: CreateProjectInput) => Promise<Project>;
  /** Rename / update + patch in place. */
  updateProject: (id: string, input: Parameters<typeof apiUpdateProject>[1]) => Promise<Project>;
  /** Undo drop-to-create. Removes locally first so the UI clears immediately. */
  deleteProject: (id: string) => Promise<void>;
  setActiveProjectId: (id: string | null) => void;
}

interface ProjectUpdateChainEntry {
  generation: number;
  optimisticProject: Project;
  status: "pending" | "committed" | "failed";
  committedProject: Project | null;
}

interface ProjectUpdateChain {
  baseProject: Project;
  baseMutation: ProjectListMutation | null;
  entries: ProjectUpdateChainEntry[];
}

const projectStoreState: StateCreator<ProjectStoreState> = (set, get) => ({
  projects: EMPTY_PROJECTS,
  activeProjectId: null,
  isLoading: false,
  hasFetched: false,
  error: null,
  projectListMutationGeneration: 0,
  projectListMutations: {},
  activeProjectSelectionGeneration: 0,
  projectUpdateChains: {},

  fetchProjects: () => {
    const identity = projectFetchIdentity();
    const inFlight = fetchProjectsInFlight.get(identity);
    if (inFlight) return inFlight;

    const startedAt = ++fetchProjectsSequence;
    const mutationGenerationsAtRequestStart = Object.fromEntries(
      Object.entries(get().projectListMutations).map(([id, mutation]) => [id, mutation.generation]),
    );
    const favoriteSnapshotVersion = useProjectFavoritesStore.getState().mutationVersion;
    const request = (async () => {
      if (get().projects.length === 0) {
        set({ isLoading: true, error: null });
      } else {
        set({ error: null });
      }
      try {
        const serverProjects = await apiListProjects();
        if (startedAt !== fetchProjectsSequence || identity !== projectFetchIdentity()) return;
        let projects: Project[] = [];
        set((state) => {
          const result = reconcileProjectList(
            serverProjects,
            state.projectListMutations,
            mutationGenerationsAtRequestStart,
          );
          projects = result.projects;
          const projectListMutations = { ...state.projectListMutations };
          for (const id of result.acknowledgedMutationIds) delete projectListMutations[id];
          return { projects, projectListMutations, isLoading: false, hasFetched: true };
        });
        void useProjectFavoritesStore.getState().hydrateFromProjects(projects, favoriteSnapshotVersion);
      } catch (err) {
        if (startedAt !== fetchProjectsSequence || identity !== projectFetchIdentity()) return;
        set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
      }
    })().finally(() => {
      if (fetchProjectsInFlight.get(identity) === request) fetchProjectsInFlight.delete(identity);
    });
    fetchProjectsInFlight.set(identity, request);
    return request;
  },

  createProject: async (input) => {
    // Optimistic flip BEFORE await (AGENTS.md § Conditional gotchas) — prepend a pending
    // tile so the canvas overlay doesn't blink the empty state. Replaced
    // on response.
    const tempId = `pending-${secureUuid()}`;
    const optimistic: Project = {
      id: tempId,
      teamId: "",
      name: input.name,
      slug: input.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 40),
      description: input.description ?? null,
      visibility: input.visibility ?? "team",
      defaultAccess: input.defaultAccess ?? "edit",
      kind: "standard",
      status: "active",
      coverImagePath: null,
      workspaceModelEnabled: false,
      createdBy: null,
      createdByName: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      archivedAt: null,
      currentUserRole: "owner",
      currentUserCanEdit: true,
      isFavorite: false,
      collaborators: [],
    };
    let optimisticGeneration = 0;
    set((s) => {
      optimisticGeneration = s.projectListMutationGeneration + 1;
      return {
        projects: [optimistic, ...s.projects],
        projectListMutationGeneration: optimisticGeneration,
        projectListMutations: {
          ...s.projectListMutations,
          [tempId]: {
            generation: optimisticGeneration,
            kind: "upsert",
            phase: "pending",
            project: optimistic,
          },
        },
      };
    });
    try {
      const created = await apiCreateProject(input);
      set((s) => {
        const generation = s.projectListMutationGeneration + 1;
        const projectListMutations = { ...s.projectListMutations };
        if (projectListMutations[tempId]?.generation === optimisticGeneration) delete projectListMutations[tempId];
        projectListMutations[created.id] = {
          generation,
          kind: "upsert",
          phase: "committed",
          project: created,
        };
        return {
          projects: [created, ...s.projects.filter((p) => p.id !== tempId && p.id !== created.id)],
          activeProjectId: created.id,
          activeProjectSelectionGeneration: s.activeProjectSelectionGeneration + 1,
          projectListMutationGeneration: generation,
          projectListMutations,
        };
      });
      return created;
    } catch (err) {
      // Revert optimistic add on failure.
      set((s) => {
        const projectListMutations = { ...s.projectListMutations };
        if (projectListMutations[tempId]?.generation === optimisticGeneration) delete projectListMutations[tempId];
        return {
          projects: s.projects.filter((p) => p.id !== tempId),
          projectListMutations,
          error: err instanceof Error ? err.message : String(err),
        };
      });
      throw err;
    }
  },

  updateProject: async (id, input) => {
    let optimisticGeneration = 0;
    set((s) => {
      const current = s.projects.find((project) => project.id === id);
      if (!current) return s;
      const optimistic = { ...current, ...input };
      optimisticGeneration = s.projectListMutationGeneration + 1;
      const existingChain = s.projectUpdateChains[id];
      const chain: ProjectUpdateChain = existingChain ?? {
        baseProject: current,
        baseMutation: s.projectListMutations[id] ?? null,
        entries: [],
      };
      return {
        projects: s.projects.map((project) => (project.id === id ? optimistic : project)),
        projectListMutationGeneration: optimisticGeneration,
        projectListMutations: {
          ...s.projectListMutations,
          [id]: {
            generation: optimisticGeneration,
            kind: "upsert",
            phase: "pending",
            project: optimistic,
          },
        },
        projectUpdateChains: {
          ...s.projectUpdateChains,
          [id]: {
            ...chain,
            entries: [
              ...chain.entries,
              {
                generation: optimisticGeneration,
                optimisticProject: optimistic,
                status: "pending",
                committedProject: null,
              },
            ],
          },
        },
      };
    });
    try {
      const updated = await apiUpdateProject(id, input);
      set((s) => {
        const chain = s.projectUpdateChains[id];
        if (!chain) return s;
        const entryIndex = chain.entries.findIndex((entry) => entry.generation === optimisticGeneration);
        if (entryIndex < 0) return s;
        const entries = chain.entries.map((entry, index) =>
          index === entryIndex ? { ...entry, status: "committed" as const, committedProject: updated } : entry,
        );
        if (entryIndex !== entries.length - 1) {
          return { projectUpdateChains: { ...s.projectUpdateChains, [id]: { ...chain, entries } } };
        }
        const generation = s.projectListMutationGeneration + 1;
        const projectUpdateChains = { ...s.projectUpdateChains };
        delete projectUpdateChains[id];
        return {
          projects: s.projects.map((project) => (project.id === id ? updated : project)),
          projectListMutationGeneration: generation,
          projectListMutations: {
            ...s.projectListMutations,
            [id]: { generation, kind: "upsert", phase: "committed", project: updated },
          },
          projectUpdateChains,
        };
      });
      return updated;
    } catch (err) {
      set((s) => {
        const chain = s.projectUpdateChains[id];
        if (!chain) return s;
        const entryIndex = chain.entries.findIndex((entry) => entry.generation === optimisticGeneration);
        if (entryIndex < 0) return s;
        const entries = chain.entries.map((entry, index) =>
          index === entryIndex ? { ...entry, status: "failed" as const } : entry,
        );
        if (entryIndex !== entries.length - 1) {
          return { projectUpdateChains: { ...s.projectUpdateChains, [id]: { ...chain, entries } } };
        }

        while (entries.at(-1)?.status === "failed") entries.pop();
        const surviving = entries.at(-1);
        const projectListMutations = { ...s.projectListMutations };
        const projectUpdateChains = { ...s.projectUpdateChains };
        if (!surviving) {
          if (chain.baseMutation) projectListMutations[id] = chain.baseMutation;
          else delete projectListMutations[id];
          delete projectUpdateChains[id];
          return {
            projects: s.projects.map((project) => (project.id === id ? chain.baseProject : project)),
            projectListMutations,
            projectUpdateChains,
          };
        }
        if (surviving.status === "committed" && surviving.committedProject) {
          const committedProject = surviving.committedProject;
          const generation = s.projectListMutationGeneration + 1;
          projectListMutations[id] = {
            generation,
            kind: "upsert",
            phase: "committed",
            project: committedProject,
          };
          delete projectUpdateChains[id];
          return {
            projects: s.projects.map((project) => (project.id === id ? committedProject : project)),
            projectListMutationGeneration: generation,
            projectListMutations,
            projectUpdateChains,
          };
        }
        projectListMutations[id] = {
          generation: surviving.generation,
          kind: "upsert",
          phase: "pending",
          project: surviving.optimisticProject,
        };
        projectUpdateChains[id] = { ...chain, entries };
        return {
          projects: s.projects.map((project) => (project.id === id ? surviving.optimisticProject : project)),
          projectListMutations,
          projectUpdateChains,
        };
      });
      throw err;
    }
  },

  deleteProject: async (id) => {
    const projectsBeforeDelete = get().projects;
    const deletedProjectIndex = projectsBeforeDelete.findIndex((project) => project.id === id);
    const deletedProject = deletedProjectIndex >= 0 ? (projectsBeforeDelete[deletedProjectIndex] ?? null) : null;
    let deleteGeneration = 0;
    let activeSelectionGenerationAtDelete = 0;
    let clearedActiveProject = false;
    set((s) => {
      deleteGeneration = s.projectListMutationGeneration + 1;
      clearedActiveProject = s.activeProjectId === id;
      activeSelectionGenerationAtDelete = s.activeProjectSelectionGeneration + (clearedActiveProject ? 1 : 0);
      const projectUpdateChains = { ...s.projectUpdateChains };
      delete projectUpdateChains[id];
      return {
        projects: s.projects.filter((p) => p.id !== id),
        activeProjectId: clearedActiveProject ? null : s.activeProjectId,
        activeProjectSelectionGeneration: activeSelectionGenerationAtDelete,
        projectListMutationGeneration: deleteGeneration,
        projectListMutations: {
          ...s.projectListMutations,
          [id]: { generation: deleteGeneration, kind: "delete", phase: "pending" },
        },
        projectUpdateChains,
      };
    });
    try {
      await apiDeleteProject(id);
      set((s) => {
        if (s.projectListMutations[id]?.generation !== deleteGeneration) return s;
        const generation = s.projectListMutationGeneration + 1;
        return {
          projectListMutationGeneration: generation,
          projectListMutations: {
            ...s.projectListMutations,
            [id]: { generation, kind: "delete", phase: "committed" },
          },
        };
      });
      useTaskStore.getState().removeTasksForProject(id);
      useSidebarNavigationStore.getState().removeProject(id);
    } catch (err) {
      // Rollback: server rejected — restore both the project list and active selection.
      set((s) => {
        if (s.projectListMutations[id]?.generation !== deleteGeneration) return s;
        const projectListMutations = { ...s.projectListMutations };
        delete projectListMutations[id];
        const projects =
          deletedProject && !s.projects.some((project) => project.id === id)
            ? [
                ...s.projects.slice(0, Math.min(deletedProjectIndex, s.projects.length)),
                deletedProject,
                ...s.projects.slice(Math.min(deletedProjectIndex, s.projects.length)),
              ]
            : s.projects;
        const restoreActiveProject =
          clearedActiveProject &&
          s.activeProjectId === null &&
          s.activeProjectSelectionGeneration === activeSelectionGenerationAtDelete;
        return {
          projects,
          activeProjectId: restoreActiveProject ? id : s.activeProjectId,
          projectListMutations,
          error: err instanceof Error ? err.message : String(err),
        };
      });
      throw err;
    }
  },

  setActiveProjectId: (id) =>
    set((state) => ({
      activeProjectId: id,
      activeProjectSelectionGeneration: state.activeProjectSelectionGeneration + 1,
    })),
});

export const useProjectStore = create<ProjectStoreState>()(
  persist(projectStoreState, {
    name: STORAGE_KEYS.projects,
    storage: createJSONStorage(() => localStateStorage),
    version: PROJECT_STORE_VERSION,
    migrate: (persistedState, version) => (version === PROJECT_STORE_VERSION ? persistedState : { projects: [] }),
    merge: mergePersistedProjectStore,
    partialize: (state) => ({ projects: state.projects }),
  }),
);

registerAuthenticatedStateReset("project-store", () => {
  useProjectStore.setState({
    projects: EMPTY_PROJECTS,
    activeProjectId: null,
    isLoading: false,
    hasFetched: false,
    error: null,
    projectListMutationGeneration: 0,
    projectListMutations: {},
    activeProjectSelectionGeneration: 0,
    projectUpdateChains: {},
  });
});
