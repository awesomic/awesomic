import { useEffect, useRef } from "react";
import { usePreviewFilePrefsStore } from "@/stores/preview-file-prefs-store";
import { usePreviewStore } from "@/stores/preview-store";

/**
 * Keeps the device mode per file: opening a file restores the mode last picked
 * for it (Desktop when none), and picking a mode while it is open remembers it.
 */
export function usePreviewFileViewport(fileKey: string | null): void {
  const viewport = usePreviewStore((s) => s.viewport);
  const appliedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!fileKey) {
      // Leaving for a non-HTML preview: the next file shown, even the same one, is opened afresh.
      appliedKeyRef.current = null;
      return;
    }
    if (appliedKeyRef.current !== fileKey) {
      // A newly opened file: apply its mode instead of recording the previous file's.
      appliedKeyRef.current = fileKey;
      const remembered = usePreviewFilePrefsStore.getState().viewportByFile[fileKey] ?? "desktop";
      if (remembered !== usePreviewStore.getState().viewport) usePreviewStore.getState().setViewport(remembered);
      return;
    }
    usePreviewFilePrefsStore.getState().rememberViewport(fileKey, viewport);
  }, [fileKey, viewport]);
}
