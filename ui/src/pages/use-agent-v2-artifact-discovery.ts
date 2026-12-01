import { useEffect, useState } from "react";
import { useArtifactDiscovery } from "@/hooks/useArtifactDiscovery";
import type { AgentV2RouteMode } from "@/lib/agent-v2-route-state";

interface ArtifactDiscoveryLatch {
  sessionId: string | null;
  previewOpened: boolean;
}

export function latchArtifactDiscoverySession(
  current: ArtifactDiscoveryLatch,
  sessionId: string | null,
  mode: AgentV2RouteMode,
): ArtifactDiscoveryLatch {
  if (current.sessionId !== sessionId) return { sessionId, previewOpened: mode === "preview" };
  return current.previewOpened || mode !== "preview" ? current : { ...current, previewOpened: true };
}

export function artifactDiscoverySessionId(latch: ArtifactDiscoveryLatch, sessionId: string | null): string | null {
  return latch.sessionId === sessionId && latch.previewOpened ? sessionId : null;
}

/** Defers the workspace-wide scan until the preview/canvas is useful to the user. */
export function useAgentV2ArtifactDiscovery(sessionId: string | null, mode: AgentV2RouteMode) {
  const [latch, setLatch] = useState<ArtifactDiscoveryLatch>(() => ({
    sessionId,
    previewOpened: mode === "preview",
  }));

  useEffect(() => {
    setLatch((current) => latchArtifactDiscoverySession(current, sessionId, mode));
  }, [mode, sessionId]);

  return useArtifactDiscovery(artifactDiscoverySessionId(latch, sessionId));
}
