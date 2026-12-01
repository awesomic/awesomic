import { useCallback } from "react";
import { usePane } from "@/components/tabs/pane-router";
import { usePreviewStore } from "@/stores/preview-store";

/** The owner outside the tab workspace, where the page is the window's only one. */
const WINDOW_OWNER = "window";

/**
 * This page instance's fullscreen preview. One chat can be mounted twice — in
 * its own tab and in a view tab beside it — so fullscreen is owned by the tab
 * that opened it, and only that instance shows (or can close) the overlay.
 */
export function usePreviewFullscreen(): { isFullscreen: boolean; setFullscreen: (open: boolean) => void } {
  const owner = usePane()?.tabId || WINDOW_OWNER;
  const isFullscreen = usePreviewStore((state) => state.fullscreenOwner === owner);
  const setOwned = usePreviewStore((state) => state.setFullscreen);
  const setFullscreen = useCallback((open: boolean) => setOwned(owner, open), [owner, setOwned]);
  return { isFullscreen, setFullscreen };
}
