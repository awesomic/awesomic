import type { ComponentProps } from "react";
import { VideoStudioPanel } from "@/components/video-studio/VideoStudioPanel";
import type { AgentV2RouteState } from "@/lib/agent-v2-route-state";
import { VideoEditorPage } from "@/pages/VideoEditorPage";

interface AgentVideoViewProps extends ComponentProps<typeof VideoStudioPanel> {
  canonicalProjectId: string | null;
  canLeaveCanonicalRef?: NonNullable<ComponentProps<typeof VideoEditorPage>>["canLeaveCanonicalRef"];
  agentDisplayStatus?: NonNullable<ComponentProps<typeof VideoEditorPage>>["agentDisplayStatus"];
}

export function AgentVideoView({
  canonicalProjectId,
  canLeaveCanonicalRef,
  agentDisplayStatus,
  ...legacyPanelProps
}: AgentVideoViewProps) {
  return canonicalProjectId ? (
    <VideoEditorPage
      projectId={canonicalProjectId}
      canLeaveCanonicalRef={canLeaveCanonicalRef}
      agentDisplayStatus={agentDisplayStatus}
    />
  ) : (
    <VideoStudioPanel {...legacyPanelProps} />
  );
}

interface AgentVideoRouteViewProps
  extends Pick<
    AgentVideoViewProps,
    "canonicalProjectId" | "canLeaveCanonicalRef" | "agentDisplayStatus" | "taskId" | "projectId"
  > {
  routeState: AgentV2RouteState;
  updateRouteState: (next: Partial<AgentV2RouteState>) => void;
}

/**
 * The Video Studio view of a chat, with the route's own selection in it: the
 * shot and the asset the address names, and the write that keeps the address
 * in step with what the canvas selects.
 */
export function AgentVideoRouteView({ routeState, updateRouteState, ...viewProps }: AgentVideoRouteViewProps) {
  return (
    <AgentVideoView
      {...viewProps}
      videoProjectId={routeState.videoProjectId}
      selectedShotId={routeState.videoShotId}
      selectedAssetId={routeState.videoAssetId}
      onRouteTargetChange={({ videoProjectId, selectedShotId, selectedNodeType, selectedAssetId }) =>
        updateRouteState({
          mode: "video",
          videoProjectId,
          videoShotId: selectedShotId,
          videoNodeType: selectedNodeType,
          videoAssetId: selectedAssetId,
        })
      }
    />
  );
}
