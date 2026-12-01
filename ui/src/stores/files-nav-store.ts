import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { FilesLocation } from "../components/project/generated-file-tree";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

interface FilesNavActions {
  createFolder?: () => void;
  addFiles?: () => void;
  cleanUp?: () => void;
}

export type FilesSortKey = "manual" | "name" | "kind" | "date" | "size";
export type FilesSortDir = "asc" | "desc";
export type FilesSourceFilter = "all" | "generated" | "uploaded";

/**
 * Finder semantics: picking a sort key resets the direction to the one that key
 * reads naturally in (A→Z for text, newest/largest first for date and size).
 * "manual" keeps desc because the list view maps it onto the date column.
 */
export const FILES_SORT_DEFAULT_DIR: Record<FilesSortKey, FilesSortDir> = {
  manual: "desc",
  name: "asc",
  kind: "asc",
  date: "desc",
  size: "desc",
};

interface FilesNavStore {
  location: FilesLocation | null;
  bindProject: (projectId: string) => void;
  navigateToRealFolder: (projectId: string, realFolderId: string | null) => void;
  navigateToVirtualPath: (projectId: string, realFolderId: string | null, virtualPath: readonly string[]) => void;
  /**
   * A file another surface asked Files to open (a chat link to a file the
   * preview cannot show). Files consumes it once by selecting that file; it is
   * never persisted, so a reload never reopens a stale request. It names its
   * project so a Files panel showing another project leaves it alone.
   */
  focusedFile: { projectId: string; fileId: string } | null;
  focusFile: (projectId: string, fileId: string) => void;
  clearFocusedFile: () => void;
  locationMutationPending: number;
  beginLocationMutation: () => void;
  endLocationMutation: () => void;
  search: string;
  setSearch: (s: string) => void;
  sortKey: FilesSortKey;
  setSortKey: (k: FilesSortKey) => void;
  sortDir: FilesSortDir;
  setSortDir: (d: FilesSortDir) => void;
  sourceFilter: FilesSourceFilter;
  setSourceFilter: (f: FilesSourceFilter) => void;
  actions: FilesNavActions;
  registerActions: (a: FilesNavActions) => void;
  reset: () => void;
}

function parsePersistedFilesLocation(value: unknown): FilesLocation | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<FilesLocation>;
  if (typeof candidate.projectId !== "string" || candidate.projectId.length === 0) return null;
  if (candidate.realFolderId !== null && typeof candidate.realFolderId !== "string") return null;
  if (!Array.isArray(candidate.virtualPath) || candidate.virtualPath.some((segment) => typeof segment !== "string")) {
    return null;
  }
  return {
    projectId: candidate.projectId,
    realFolderId: candidate.realFolderId ?? null,
    virtualPath: [...candidate.virtualPath],
  };
}

export const useFilesNavStore = create<FilesNavStore>()(
  persist(
    (set) => ({
      location: null,
      // Sort survives a project switch: it is a workspace-wide preference, not
      // a property of one project. Search and the source filter still reset —
      // both HIDE rows, and carrying a hidden-rows state into a project the
      // user just opened reads as "my files are gone".
      bindProject: (projectId) =>
        set((state) =>
          state.location?.projectId === projectId
            ? state
            : {
                location: { projectId, realFolderId: null, virtualPath: [] },
                focusedFile: null,
                locationMutationPending: 0,
                search: "",
                sourceFilter: "all",
                actions: {},
              },
        ),
      navigateToRealFolder: (projectId, realFolderId) =>
        set((state) =>
          state.location?.projectId === projectId ? { location: { projectId, realFolderId, virtualPath: [] } } : state,
        ),
      navigateToVirtualPath: (projectId, realFolderId, virtualPath) =>
        set((state) =>
          state.location?.projectId === projectId
            ? { location: { projectId, realFolderId, virtualPath: [...virtualPath] } }
            : state,
        ),
      focusedFile: null,
      focusFile: (projectId, fileId) =>
        set((state) => (state.location?.projectId === projectId ? { focusedFile: { projectId, fileId } } : state)),
      clearFocusedFile: () => set({ focusedFile: null }),
      locationMutationPending: 0,
      beginLocationMutation: () => set((state) => ({ locationMutationPending: state.locationMutationPending + 1 })),
      endLocationMutation: () =>
        set((state) => ({ locationMutationPending: Math.max(0, state.locationMutationPending - 1) })),
      search: "",
      setSearch: (s) => set({ search: s }),
      sortKey: "manual",
      setSortKey: (k) => set({ sortKey: k, sortDir: FILES_SORT_DEFAULT_DIR[k] }),
      sortDir: "desc",
      setSortDir: (d) => set({ sortDir: d }),
      sourceFilter: "all",
      setSourceFilter: (f) => set({ sourceFilter: f }),
      actions: {},
      registerActions: (a) => set({ actions: a }),
      reset: () =>
        set({
          location: null,
          focusedFile: null,
          locationMutationPending: 0,
          search: "",
          sortKey: "manual",
          sortDir: "desc",
          sourceFilter: "all",
          actions: {},
        }),
    }),
    {
      name: STORAGE_KEYS.filesNavigation,
      storage: createJSONStorage(() => localStateStorage),
      partialize: (state) => ({ location: state.location, sortKey: state.sortKey, sortDir: state.sortDir }),
      merge: (persisted, current) => {
        const stored = persisted && typeof persisted === "object" ? (persisted as Partial<FilesNavStore>) : null;
        // Object.hasOwn, not `in`: `in` walks the prototype chain, so a crafted
        // `sortKey: "toString"` would hydrate verbatim and leave the Sort radio
        // group showing nothing selected.
        const storedKey = stored?.sortKey;
        const sortKey = storedKey && Object.hasOwn(FILES_SORT_DEFAULT_DIR, storedKey) ? storedKey : current.sortKey;
        // A direction is only meaningful next to the key it was chosen for, so a
        // rejected key discards the stored direction with it.
        const keptKey = sortKey === storedKey;
        const storedDir = stored?.sortDir;
        const sortDir =
          keptKey && (storedDir === "asc" || storedDir === "desc") ? storedDir : FILES_SORT_DEFAULT_DIR[sortKey];
        return {
          ...current,
          location: stored ? parsePersistedFilesLocation(stored.location) : null,
          sortKey,
          sortDir,
        };
      },
    },
  ),
);

registerAuthenticatedStateReset("files-nav-store", () => {
  useFilesNavStore.getState().reset();
});
