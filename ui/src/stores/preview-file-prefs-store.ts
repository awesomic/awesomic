import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { Viewport } from "@/stores/preview-store";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/** Most entries kept per map; the oldest go first, so the stored state stays small. */
const PREVIEW_FILE_PREFS_LIMIT = 300;

/**
 * Per-file preview choices, keyed by `previewFileKey(session, path)`: the device
 * mode the user picked for that file (Desktop is the default and is not stored)
 * and whether they dismissed the "looks like a phone screen" hint.
 */
interface PreviewFilePrefsState {
  viewportByFile: Record<string, Viewport>;
  dismissedPhoneHintByFile: Record<string, true>;
  rememberViewport: (fileKey: string, viewport: Viewport) => void;
  dismissPhoneHint: (fileKey: string) => void;
}

export function previewFileKey(sessionId: string, path: string): string {
  return `${sessionId}:${path}`;
}

/** Returns `map` with `key` set to `value` (or removed for `undefined`), re-inserted last and capped. */
export function withCappedEntry<T>(
  map: Record<string, T>,
  key: string,
  value: T | undefined,
  limit = PREVIEW_FILE_PREFS_LIMIT,
): Record<string, T> {
  const entries = Object.entries(map).filter(([k]) => k !== key);
  if (value !== undefined) entries.push([key, value]);
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - limit)));
}

export const usePreviewFilePrefsStore = create<PreviewFilePrefsState>()(
  persist(
    (set) => ({
      viewportByFile: {},
      dismissedPhoneHintByFile: {},
      rememberViewport: (fileKey, viewport) =>
        set((s) => {
          if ((s.viewportByFile[fileKey] ?? "desktop") === viewport) return s;
          return {
            viewportByFile: withCappedEntry(s.viewportByFile, fileKey, viewport === "desktop" ? undefined : viewport),
          };
        }),
      dismissPhoneHint: (fileKey) =>
        set((s) =>
          s.dismissedPhoneHintByFile[fileKey]
            ? s
            : { dismissedPhoneHintByFile: withCappedEntry(s.dismissedPhoneHintByFile, fileKey, true as const) },
        ),
    }),
    {
      name: STORAGE_KEYS.previewFilePrefs,
      storage: createJSONStorage(() => localStateStorage),
      partialize: (s) => ({ viewportByFile: s.viewportByFile, dismissedPhoneHintByFile: s.dismissedPhoneHintByFile }),
    },
  ),
);

registerAuthenticatedStateReset("preview-file-prefs-store", () => {
  usePreviewFilePrefsStore.setState({ viewportByFile: {}, dismissedPhoneHintByFile: {} });
});
