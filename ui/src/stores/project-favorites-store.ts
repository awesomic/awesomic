import { create } from "zustand";
import {
  favoriteProject,
  importProjectFavorites,
  type ProjectFavoriteImportResponse,
  type ProjectFavoriteMutationResponse,
  unfavoriteProject,
} from "../api/project-favorites";
import type { Project } from "../api/projects";
import { readStoredProjectRailPreferences, retireLegacyProjectFavoriteIds } from "../lib/project-rail-preferences";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

const EMPTY_FAVORITE_IDS: string[] = [];

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

function withFavorite(ids: readonly string[], projectId: string, favorite: boolean): string[] {
  const unique = uniqueIds(ids);
  if (favorite) return unique.includes(projectId) ? unique : [...unique, projectId];
  return unique.filter((id) => id !== projectId);
}

export interface ProjectFavoritesApi {
  favoriteProject: (projectId: string) => Promise<ProjectFavoriteMutationResponse>;
  importProjectFavorites: (projectIds: readonly string[]) => Promise<ProjectFavoriteImportResponse>;
  unfavoriteProject: (projectId: string) => Promise<ProjectFavoriteMutationResponse>;
}

export interface ProjectFavoritesLegacyStorage {
  readFavoriteProjectIds: () => string[];
  retireFavoriteProjectIds: () => void;
}

export interface ProjectFavoritesState {
  favoriteProjectIds: string[];
  pendingProjectIds: string[];
  mutationVersion: number;
  isHydrated: boolean;
  isImporting: boolean;
  error: string | null;
  hydrateFromProjects: (
    projects: readonly Pick<Project, "id" | "isFavorite">[],
    expectedMutationVersion?: number,
  ) => Promise<void>;
  reconcileVisibleProjects: (projects: readonly Pick<Project, "id" | "isFavorite">[]) => Promise<void>;
  toggleFavorite: (projectId: string) => Promise<void>;
  reset: () => void;
}

function reconcileCanonicalIds(
  canonicalIds: readonly string[],
  state: Pick<ProjectFavoritesState, "favoriteProjectIds" | "pendingProjectIds">,
): string[] {
  let next = uniqueIds(canonicalIds);
  for (const pendingId of state.pendingProjectIds) {
    next = withFavorite(next, pendingId, state.favoriteProjectIds.includes(pendingId));
  }
  return next;
}

export function createProjectFavoritesStore(
  api: ProjectFavoritesApi = { favoriteProject, importProjectFavorites, unfavoriteProject },
  legacyStorage: ProjectFavoritesLegacyStorage = {
    readFavoriteProjectIds: () => readStoredProjectRailPreferences().favoriteProjectIds,
    retireFavoriteProjectIds: retireLegacyProjectFavoriteIds,
  },
) {
  let legacyImportPromise: Promise<void> | null = null;
  const mutationPromises = new Map<string, Promise<void>>();
  let generation = 0;

  const store = create<ProjectFavoritesState>()((set, get) => {
    async function ensureLegacyImport(): Promise<void> {
      if (legacyImportPromise) return legacyImportPromise;
      const legacyIds = legacyStorage.readFavoriteProjectIds();
      if (legacyIds.length === 0) return;

      const operationGeneration = generation;
      let importPromise!: Promise<void>;
      importPromise = (async () => {
        set({ isImporting: true, error: null });
        try {
          const response = await api.importProjectFavorites(legacyIds);
          if (operationGeneration !== generation) return;
          set((state) => ({
            favoriteProjectIds: reconcileCanonicalIds(response.favoriteProjectIds, state),
            isHydrated: true,
            isImporting: false,
          }));
          if (response.importClaimed) legacyStorage.retireFavoriteProjectIds();
        } catch (error) {
          if (operationGeneration === generation) {
            set({
              isImporting: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          throw error;
        } finally {
          if (legacyImportPromise === importPromise) legacyImportPromise = null;
        }
      })();
      legacyImportPromise = importPromise;
      return legacyImportPromise;
    }

    return {
      favoriteProjectIds: EMPTY_FAVORITE_IDS,
      pendingProjectIds: EMPTY_FAVORITE_IDS,
      mutationVersion: 0,
      isHydrated: false,
      isImporting: false,
      error: null,

      hydrateFromProjects: async (projects, expectedMutationVersion = get().mutationVersion) => {
        const canonicalIds = projects.filter((project) => project.isFavorite).map((project) => project.id);
        set((state) => ({
          favoriteProjectIds:
            state.mutationVersion === expectedMutationVersion
              ? reconcileCanonicalIds(canonicalIds, state)
              : state.favoriteProjectIds,
          isHydrated: true,
          error: null,
        }));
        await ensureLegacyImport().catch(() => {
          // Project list remains usable; legacy ids stay intact for the next retry.
        });
      },

      reconcileVisibleProjects: async (projects) => {
        set((state) => {
          const visibleIds = new Set(projects.map((project) => project.id));
          let next = state.favoriteProjectIds.filter((id) => !visibleIds.has(id));
          for (const project of projects) {
            if (project.isFavorite) next = withFavorite(next, project.id, true);
          }
          return {
            favoriteProjectIds: reconcileCanonicalIds(next, state),
            isHydrated: true,
          };
        });
        await ensureLegacyImport().catch(() => {
          // The bounded rail remains usable; legacy ids stay intact for the next retry.
        });
      },

      toggleFavorite: async (projectId) => {
        const existing = mutationPromises.get(projectId);
        if (existing) return existing;

        const wasFavorite = get().favoriteProjectIds.includes(projectId);
        const operationGeneration = generation;
        set((state) => ({
          favoriteProjectIds: withFavorite(state.favoriteProjectIds, projectId, !wasFavorite),
          pendingProjectIds: withFavorite(state.pendingProjectIds, projectId, true),
          mutationVersion: state.mutationVersion + 1,
          error: null,
        }));

        let mutation!: Promise<void>;
        mutation = (async () => {
          try {
            await ensureLegacyImport();
            if (operationGeneration !== generation) return;
            const response = wasFavorite
              ? await api.unfavoriteProject(projectId)
              : await api.favoriteProject(projectId);
            if (operationGeneration !== generation) return;
            set((state) => ({
              favoriteProjectIds: withFavorite(state.favoriteProjectIds, projectId, response.isFavorite),
              pendingProjectIds: withFavorite(state.pendingProjectIds, projectId, false),
            }));
            legacyStorage.retireFavoriteProjectIds();
          } catch (error) {
            if (operationGeneration === generation) {
              set((state) => ({
                favoriteProjectIds: withFavorite(state.favoriteProjectIds, projectId, wasFavorite),
                pendingProjectIds: withFavorite(state.pendingProjectIds, projectId, false),
                error: error instanceof Error ? error.message : String(error),
              }));
            }
            throw error;
          } finally {
            if (mutationPromises.get(projectId) === mutation) mutationPromises.delete(projectId);
          }
        })();
        mutationPromises.set(projectId, mutation);
        return mutation;
      },

      reset: () => {
        generation += 1;
        legacyImportPromise = null;
        mutationPromises.clear();
        set((state) => ({
          favoriteProjectIds: EMPTY_FAVORITE_IDS,
          pendingProjectIds: EMPTY_FAVORITE_IDS,
          mutationVersion: state.mutationVersion + 1,
          isHydrated: false,
          isImporting: false,
          error: null,
        }));
      },
    };
  });

  return store;
}

export const useProjectFavoritesStore = createProjectFavoritesStore();

registerAuthenticatedStateReset("project-favorites-store", () => {
  useProjectFavoritesStore.getState().reset();
});
