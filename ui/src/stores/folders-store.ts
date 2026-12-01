/**
 * Folders store — in-memory cache of project folders, keyed by projectId.
 * Shared source of truth between `ProjectCanvas` (rubber-band create) and
 * `ProjectPage` drawer (+ New folder button) so creation in either path
 * updates both surfaces without a page reload (AGENTS.md § Non-negotiable implementation rules root-cause
 * fix for duplicated component-local state).
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas.
 */

import { create } from "zustand";
import {
  createFolder as apiCreateFolder,
  deleteFolder as apiDeleteFolder,
  listFolders as apiListFolders,
  updateFolder as apiUpdateFolder,
  type CreateFolderInput,
  type ProjectFolder,
} from "../api/folders";
import { keepIfEqual } from "../lib/keep-if-equal";
import { clearProjectPathCache } from "../lib/project-path-resolver";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

const EMPTY_FOLDERS: ProjectFolder[] = [];

export interface FoldersStoreState {
  byProject: Record<string, ProjectFolder[]>;
  loadingByProject: Record<string, boolean>;
  errorByProject: Record<string, string | null>;

  /** Read-only accessor — returns the stable `EMPTY_FOLDERS` when the
   *  project hasn't been hydrated so React's `useMemo` deps stay stable. */
  getFolders: (projectId: string) => ProjectFolder[];
  /** Hydrate from the server. Safe to call repeatedly — last call wins. */
  fetchFolders: (projectId: string) => Promise<void>;
  /** Create a folder + optimistically prepend to the list. */
  createFolder: (projectId: string, input: CreateFolderInput) => Promise<ProjectFolder>;
  /** Rename a folder — optimistic, rolls back on API error. */
  renameFolder: (projectId: string, folderId: string, newName: string) => Promise<ProjectFolder>;
  /** Move a folder under a new parent (or root if null) — optimistic. */
  moveFolder: (projectId: string, folderId: string, newParentFolderId: string | null) => Promise<ProjectFolder>;
  /** Soft-delete a folder + its descendants (backend cascades) — optimistic. */
  deleteFolder: (projectId: string, folderId: string) => Promise<void>;
  /** Remove a folder from the cache (for delete flows). */
  removeFolder: (projectId: string, folderId: string) => void;
  /** Replace the cache for a project (used by listeners reacting to
   *  external mutations, e.g. cross-component batch updates). */
  setFolders: (projectId: string, folders: ProjectFolder[]) => void;
}

const latestFetchSeqByProject = new Map<string, number>();

export const useFoldersStore = create<FoldersStoreState>()((set, get) => ({
  byProject: {},
  loadingByProject: {},
  errorByProject: {},

  getFolders: (projectId) => get().byProject[projectId] ?? EMPTY_FOLDERS,

  fetchFolders: async (projectId) => {
    // Last CALL wins, not last response: rapid successive fetches (e.g. two
    // project_file_ready events) can resolve out of order, and a stale
    // response must never overwrite newer state — it would resurrect a
    // folder the newer fetch already saw tombstoned. Each call takes a
    // sequence number; only the latest call's response (or error) applies.
    const seq = (latestFetchSeqByProject.get(projectId) ?? 0) + 1;
    latestFetchSeqByProject.set(projectId, seq);
    set((s) => ({
      loadingByProject: { ...s.loadingByProject, [projectId]: true },
      errorByProject: { ...s.errorByProject, [projectId]: null },
    }));
    try {
      const folders = await apiListFolders(projectId);
      if (latestFetchSeqByProject.get(projectId) !== seq) return;
      set((s) => ({
        // A refetch that changed nothing keeps the list's identity, so readers do not re-render.
        byProject: { ...s.byProject, [projectId]: keepIfEqual(s.byProject[projectId] ?? folders, folders) },
        loadingByProject: { ...s.loadingByProject, [projectId]: false },
      }));
    } catch (err) {
      if (latestFetchSeqByProject.get(projectId) !== seq) return;
      set((s) => ({
        loadingByProject: { ...s.loadingByProject, [projectId]: false },
        errorByProject: {
          ...s.errorByProject,
          [projectId]: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  },

  createFolder: async (projectId, input) => {
    // Retry once with a short random suffix if the server returns a unique
    // name violation — happens when two tabs / rapid clicks both see the
    // same folder count and both try to create "Folder N+1" (review-1
    // P2 #9). The suffix is user-visible but minimal; user can rename.
    try {
      const folder = await apiCreateFolder(projectId, input);
      set((s) => {
        const prev = s.byProject[projectId] ?? EMPTY_FOLDERS;
        return { byProject: { ...s.byProject, [projectId]: [folder, ...prev] } };
      });
      clearProjectPathCache(projectId);
      return folder;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/duplicate key|unique constraint|already exists/i.test(msg)) {
        const suffix = Math.random().toString(36).slice(2, 6);
        const retryInput = { ...input, name: `${input.name} ${suffix}` };
        const folder = await apiCreateFolder(projectId, retryInput);
        set((s) => {
          const prev = s.byProject[projectId] ?? EMPTY_FOLDERS;
          return { byProject: { ...s.byProject, [projectId]: [folder, ...prev] } };
        });
        clearProjectPathCache(projectId);
        return folder;
      }
      throw err;
    }
  },

  renameFolder: async (projectId, folderId, newName) => {
    const before = get().byProject[projectId];
    // Optimistic: patch name in the cache immediately so the canvas + drawer
    // reflect the new label without waiting for the round-trip. Roll back if
    // the PATCH fails (validation error, stale folder, etc.).
    set((s) => {
      const prev = s.byProject[projectId];
      if (!prev) return s;
      return {
        byProject: {
          ...s.byProject,
          [projectId]: prev.map((f) => (f.id === folderId ? { ...f, name: newName } : f)),
        },
      };
    });
    try {
      const updated = await apiUpdateFolder(folderId, { name: newName });
      set((s) => {
        const prev = s.byProject[projectId];
        if (!prev) return s;
        return {
          byProject: {
            ...s.byProject,
            [projectId]: prev.map((f) => (f.id === folderId ? updated : f)),
          },
        };
      });
      clearProjectPathCache(projectId);
      return updated;
    } catch (err) {
      if (before) set((s) => ({ byProject: { ...s.byProject, [projectId]: before } }));
      throw err;
    }
  },

  moveFolder: async (projectId, folderId, newParentFolderId) => {
    const before = get().byProject[projectId];
    set((s) => {
      const prev = s.byProject[projectId];
      if (!prev) return s;
      return {
        byProject: {
          ...s.byProject,
          [projectId]: prev.map((f) => (f.id === folderId ? { ...f, parentFolderId: newParentFolderId } : f)),
        },
      };
    });
    try {
      const updated = await apiUpdateFolder(folderId, { parentFolderId: newParentFolderId });
      set((s) => {
        const prev = s.byProject[projectId];
        if (!prev) return s;
        return {
          byProject: {
            ...s.byProject,
            [projectId]: prev.map((f) => (f.id === folderId ? updated : f)),
          },
        };
      });
      clearProjectPathCache(projectId);
      return updated;
    } catch (err) {
      if (before) set((s) => ({ byProject: { ...s.byProject, [projectId]: before } }));
      throw err;
    }
  },

  deleteFolder: async (projectId, folderId) => {
    const before = get().byProject[projectId];
    // Backend recursively soft-deletes the whole subtree via the CTE in
    // `routes/folders.ts::deleteFolder`, so the client cache must prune
    // descendants too — otherwise nested folders stay visible locally
    // after the server has dropped them (Codex /review round-9 —
    // 2026-04-23).
    set((s) => {
      const prev = s.byProject[projectId];
      if (!prev) return s;
      const toDelete = new Set<string>([folderId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const f of prev) {
          if (!toDelete.has(f.id) && f.parentFolderId && toDelete.has(f.parentFolderId)) {
            toDelete.add(f.id);
            changed = true;
          }
        }
      }
      return { byProject: { ...s.byProject, [projectId]: prev.filter((f) => !toDelete.has(f.id)) } };
    });
    try {
      await apiDeleteFolder(folderId);
      clearProjectPathCache(projectId);
    } catch (err) {
      if (before) set((s) => ({ byProject: { ...s.byProject, [projectId]: before } }));
      throw err;
    }
  },

  removeFolder: (projectId, folderId) => {
    set((s) => {
      const prev = s.byProject[projectId];
      if (!prev) return s;
      return { byProject: { ...s.byProject, [projectId]: prev.filter((f) => f.id !== folderId) } };
    });
  },

  setFolders: (projectId, folders) => {
    set((s) => ({ byProject: { ...s.byProject, [projectId]: folders } }));
  },
}));

registerAuthenticatedStateReset("folders-store", () => {
  latestFetchSeqByProject.clear();
  useFoldersStore.setState({ byProject: {}, loadingByProject: {}, errorByProject: {} });
});
