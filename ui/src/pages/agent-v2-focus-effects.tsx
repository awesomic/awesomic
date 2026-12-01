import { type RefObject, useEffect } from "react";
import { useIsFocusedPane } from "@/components/tabs/pane-router";
import { shouldIgnorePreviewArrowKey } from "@/lib/preview-arrow-relay";

/**
 * The focus-dependent effects of a chat page, as leaves that render nothing.
 * Moving focus between panes re-renders these alone, not the page around them.
 */

/** Several panes can show chats at once; the focused one is the window's active chat. */
export function FocusedChatClaim({
  taskId,
  setActiveTaskId,
}: {
  taskId: string;
  setActiveTaskId: (taskId: string | null) => void;
}): null {
  const focusedPane = useIsFocusedPane();
  useEffect(() => {
    if (!focusedPane) return;
    setActiveTaskId(taskId);
    return () => setActiveTaskId(null);
  }, [focusedPane, taskId, setActiveTaskId]);
  return null;
}

/** Arrow keys walk the preview's slides — in the focused pane only, so two previews never both turn. */
export function PreviewArrowKeys({
  enabled,
  hasPrevious,
  hasNext,
  navigatePreview,
  previewIframeRef,
  fullscreenPreviewIframeRef,
}: {
  enabled: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  navigatePreview: (direction: "previous" | "next") => void;
  previewIframeRef: RefObject<HTMLIFrameElement | null>;
  fullscreenPreviewIframeRef: RefObject<HTMLIFrameElement | null>;
}): null {
  const focusedPane = useIsFocusedPane();
  useEffect(() => {
    if (!enabled || !focusedPane) return;

    const handleArrowKey = (key: string): boolean => {
      if (key === "ArrowLeft" && hasPrevious) {
        navigatePreview("previous");
        return true;
      }
      if (key === "ArrowRight" && hasNext) {
        navigatePreview("next");
        return true;
      }
      return false;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnorePreviewArrowKey(event)) return;
      if (handleArrowKey(event.key)) {
        event.preventDefault();
      }
    };

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; key?: unknown } | null;
      if (!data || data.type !== "somic:preview-arrow-key" || typeof data.key !== "string") return;
      const normalPreviewWindow = previewIframeRef.current?.contentWindow ?? null;
      const fullscreenPreviewWindow = fullscreenPreviewIframeRef.current?.contentWindow ?? null;
      if (event.source !== normalPreviewWindow && event.source !== fullscreenPreviewWindow) return;
      handleArrowKey(data.key);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("message", onMessage);
    };
  }, [enabled, focusedPane, hasNext, hasPrevious, navigatePreview, previewIframeRef, fullscreenPreviewIframeRef]);
  return null;
}
