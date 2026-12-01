import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { isMobileViewport } from "../components/project/recents-mobile/use-mobile-viewport";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";

export type FilesViewMode = "grid" | "list";

/**
 * A canvas of icons is a pointer idea: it wants drag, marquee select and room.
 * A phone opens Files to read and pick, so the list is the default there — until
 * the user chooses otherwise, which persists as before.
 */
function defaultFilesView(): FilesViewMode {
  return isMobileViewport() ? "list" : "grid";
}

interface FilesViewStore {
  view: FilesViewMode;
  setView: (view: FilesViewMode) => void;
}

export const useFilesViewStore = create<FilesViewStore>()(
  persist(
    (set) => ({
      view: defaultFilesView(),
      setView: (view) => set({ view }),
    }),
    {
      name: STORAGE_KEYS.filesViewMode,
      storage: createJSONStorage(() => localStateStorage),
    },
  ),
);
