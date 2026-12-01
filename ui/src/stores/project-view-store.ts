/**
 * Project view store — Sprint 3 §3.
 *
 * Tracks whether the `/projects/:id` surface is showing the spatial
 * canvas or the flat list view. Persisted per-machine so reopening the
 * same project on the same browser restores the user's last chosen view.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas.
 */

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";

export type ProjectViewMode = "canvas" | "list" | "chats" | "artifact";

interface ProjectViewState {
  viewMode: ProjectViewMode;
  setViewMode: (mode: ProjectViewMode) => void;
  toggle: () => void;
}

export const useProjectViewStore = create<ProjectViewState>()(
  persist(
    (set, get) => ({
      viewMode: "canvas",
      setViewMode: (mode) => set({ viewMode: mode }),
      toggle: () => set({ viewMode: get().viewMode === "canvas" ? "list" : "canvas" }),
    }),
    { name: STORAGE_KEYS.projectViewMode, storage: createJSONStorage(() => localStateStorage) },
  ),
);
