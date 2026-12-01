import { useCallback, useMemo } from "react";
import type { SendMessageVideoContext } from "../api/agent-session";
import type { AgentV2RouteState } from "../lib/agent-v2-route-state";
import { useVideoStudioStore } from "../stores/video-studio-store";

/** Legacy canvas selection and its existing pre-send save barrier. */
export function useAgentVideoContext(canonicalProjectId: string | null, routeState: AgentV2RouteState) {
  const activeVideoProjectId = useVideoStudioStore((s) => s.projectId);
  const activeVideoGraphRevision = useVideoStudioStore((s) => s.graphRevision);
  // The task's canonical editor owns project files, not legacy graph IDs.
  // Ignore retained legacy URL targets whenever that canonical owner is active.
  const promptVideoContext = useMemo<SendMessageVideoContext | null>(() => {
    if (canonicalProjectId || !routeState.videoProjectId) return null;
    return {
      videoProjectId: routeState.videoProjectId,
      ...(activeVideoProjectId === routeState.videoProjectId ? { graphRevision: activeVideoGraphRevision } : {}),
      ...(routeState.videoShotId ? { nodeId: routeState.videoShotId } : {}),
      ...(routeState.videoNodeType ? { nodeType: routeState.videoNodeType } : {}),
      ...(routeState.videoAssetId ? { assetId: routeState.videoAssetId } : {}),
    };
  }, [
    canonicalProjectId,
    activeVideoGraphRevision,
    activeVideoProjectId,
    routeState.videoProjectId,
    routeState.videoShotId,
    routeState.videoNodeType,
    routeState.videoAssetId,
  ]);
  const prepareVideoContext = useCallback(async (): Promise<SendMessageVideoContext | null> => {
    if (canonicalProjectId || !routeState.videoProjectId) return null;
    const before = useVideoStudioStore.getState();
    if (before.projectId === routeState.videoProjectId) {
      try {
        await before.flush();
      } catch {
        throw new Error("Couldn't save the Video Studio canvas. Resolve the conflict before sending this edit.");
      }
    }
    const after = useVideoStudioStore.getState();
    return {
      videoProjectId: routeState.videoProjectId,
      ...(after.projectId === routeState.videoProjectId ? { graphRevision: after.graphRevision } : {}),
      ...(routeState.videoShotId ? { nodeId: routeState.videoShotId } : {}),
      ...(routeState.videoNodeType ? { nodeType: routeState.videoNodeType } : {}),
      ...(routeState.videoAssetId ? { assetId: routeState.videoAssetId } : {}),
    };
  }, [
    canonicalProjectId,
    routeState.videoAssetId,
    routeState.videoNodeType,
    routeState.videoProjectId,
    routeState.videoShotId,
  ]);
  return { promptVideoContext, prepareVideoContext };
}
