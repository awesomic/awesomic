import { createContext, useContext } from "react";

/**
 * Opens the publish dialog for one file. The chat page provides it; a result
 * card shows its Publish button only where something provides it.
 */
export type OpenPublishForPath = (path: string) => void;

export const ResultPublishContext = createContext<OpenPublishForPath | null>(null);

export function useOpenResultPublish(): OpenPublishForPath | null {
  return useContext(ResultPublishContext);
}

/**
 * Opens a result's file in the full-screen preview at once, skipping the split view.
 * The chat page provides it; where nothing does, the card falls back to its `onOpenPath`.
 */
export type OpenResultFullscreen = (path: string, sourceSessionId: string) => void;

export const ResultFullscreenContext = createContext<OpenResultFullscreen | null>(null);

export function useOpenResultFullscreen(): OpenResultFullscreen | null {
  return useContext(ResultFullscreenContext);
}
