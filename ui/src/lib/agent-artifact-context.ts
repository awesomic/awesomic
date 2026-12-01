import type { SendMessageArtifactContext } from "../api/agent-session";
import type { AgentV2RouteState } from "./agent-v2-route-state";

interface ArtifactContextCandidate {
  path: string;
  /** Added by manifest-scoped discovery; absent means the legacy root bundle. */
  bundleRoot?: string | undefined;
}

/**
 * Resolve the open preview to the bundle identity supplied by artifact
 * discovery. The route path alone cannot generically infer a manifest root.
 */
export function artifactContextFromRouteState(
  routeState: AgentV2RouteState,
  candidates: readonly ArtifactContextCandidate[],
): SendMessageArtifactContext | null {
  if (routeState.mode !== "preview" || !routeState.filePath) return null;
  const selected = candidates.find((candidate) => candidate.path === routeState.filePath);
  if (!selected) return null;
  return {
    bundleRoot: selected.bundleRoot ?? "",
    activeFile: selected.path,
  };
}
