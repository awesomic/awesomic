import { type RefObject, useEffect, useRef } from "react";
import type { AgentV2RouteMode } from "./agent-v2-route-state";

/** Synchronize same-task links without letting them unmount a pending canonical draft. */
export function useVideoRouteModeSync({
  routeMode,
  currentMode,
  canLeaveCanonicalRef,
  setMode,
  restoreVideoRoute,
}: {
  routeMode: AgentV2RouteMode;
  currentMode: AgentV2RouteMode;
  canLeaveCanonicalRef: RefObject<(() => boolean) | null>;
  setMode: (mode: AgentV2RouteMode) => void;
  restoreVideoRoute: () => void;
}): void {
  const previousRouteMode = useRef(routeMode);
  useEffect(() => {
    // Only a new URL intent owns this sync. Local mode changes and callback
    // refreshes must not replay an old URL over an in-progress tab transition.
    if (previousRouteMode.current === routeMode) return;
    previousRouteMode.current = routeMode;
    if (currentMode === "video" && routeMode !== "video" && canLeaveCanonicalRef.current?.() === false) {
      restoreVideoRoute();
      return;
    }
    setMode(routeMode);
  }, [canLeaveCanonicalRef, currentMode, restoreVideoRoute, routeMode, setMode]);
}

export const VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE = "data-video-studio-run-trigger";

export function findVideoStudioRunTrigger(boundary: ParentNode | null, nodeId: string): HTMLButtonElement | null {
  if (!boundary) return null;
  return (
    Array.from(boundary.querySelectorAll<HTMLButtonElement>(`[${VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE}]`)).find(
      (button) => button.getAttribute(VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE) === nodeId,
    ) ?? null
  );
}

export function shouldGuardVideoCanvasExit({
  graphDirty,
  saveError,
}: {
  graphDirty: boolean;
  saveError: boolean;
}): boolean {
  return graphDirty || saveError;
}

/**
 * Save a dirty legacy Video Studio canvas before a local navigation. A rejected
 * save keeps the current canvas mounted so its dirty snapshot can be retried
 * instead of being replaced by a later hydrate.
 */
export async function flushVideoCanvasBeforeNavigation({
  graphDirty,
  saveError,
  flush,
}: {
  graphDirty: boolean;
  saveError: boolean;
  flush: () => Promise<void>;
}): Promise<boolean> {
  if (!shouldGuardVideoCanvasExit({ graphDirty, saveError })) return true;
  try {
    await flush();
    return true;
  } catch {
    return false;
  }
}

export async function flushVideoCanvasBeforeExit({
  currentMode,
  targetVideoProjectId,
  activeVideoProjectId,
  flush,
  canLeaveCanonical,
}: {
  currentMode: AgentV2RouteMode;
  targetVideoProjectId: string | null;
  activeVideoProjectId: string | null;
  flush: () => Promise<void>;
  canLeaveCanonical?: (() => boolean) | null;
}): Promise<boolean> {
  if (currentMode === "video" && canLeaveCanonical && !canLeaveCanonical()) return false;
  if (currentMode !== "video" || !targetVideoProjectId || activeVideoProjectId !== targetVideoProjectId) return true;
  try {
    await flush();
    return true;
  } catch {
    return false;
  }
}
