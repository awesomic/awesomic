// biome-ignore-all lint/style/noRestrictedImports: bun test does not resolve @/ in page-level unit tests.
import { useEffect, useRef } from "react";
import type { ChatFileOpenOptions, PendingFileOpenState } from "../hooks/use-trusted-preview-selection";
import { previewRouteProbeSessionId, type ResolvedAgentArtifactSelection } from "../lib/agent-artifact-selection";
import type { AgentV2RouteMode, AgentV2RouteState } from "../lib/agent-v2-route-state";

interface PreviewRouteProbeOptions {
  /** The view the page shows; the address can move ahead of it for a render. */
  mode: AgentV2RouteMode;
  routeMode: AgentV2RouteMode;
  routeFilePath: string | null;
  /** The `session` param, when the link names one. */
  explicitSessionId: string | null;
  sessionId: string | null;
  /** Whether the chat's session lookup has answered; until then `sessionId` null means "not known yet". */
  sessionDiscoveryResolved: boolean;
  files: ReadonlyMap<string, { path: string; deletedAt: string | null }>;
  selection: ResolvedAgentArtifactSelection;
  selectorPath: string | null;
  setSelectorPath: (path: string | null) => void;
  allowUnlistedSelectedPath: boolean;
  pendingFileOpen: PendingFileOpenState;
  handleChatFileClick: (path: string, options: ChatFileOpenOptions) => void;
  updateRouteState: (next: Partial<AgentV2RouteState>, options: { replace: true }) => void;
}

/**
 * Whether the preview may write the file it fell back to into a file-less Preview address. Only while
 * both the page and its address are on Preview and no file is selected: in the render where the address
 * has already left Preview (Back, a link to the chat) the page's mode still says preview, and a write
 * then would send the person back.
 */
export function shouldWritePreviewFallbackPath(input: {
  mode: AgentV2RouteMode;
  routeMode: AgentV2RouteMode;
  routeFilePath: string | null;
  selectorPath: string | null;
  path: string;
}): boolean {
  if (input.mode !== "preview" || input.routeMode !== "preview" || input.selectorPath !== null) return false;
  return input.routeFilePath !== input.path;
}

/**
 * Keeps a Preview link on the file it names. A link the chat cannot vouch for yet is probed
 * through the authorized file-open path first, and while that probe runs the address is not
 * rewritten to the preview's fallback; afterwards the address follows the selection.
 */
export function usePreviewRouteProbe({
  mode,
  routeMode,
  routeFilePath,
  explicitSessionId,
  sessionId,
  sessionDiscoveryResolved,
  files,
  selection,
  selectorPath,
  setSelectorPath,
  allowUnlistedSelectedPath,
  pendingFileOpen,
  handleChatFileClick,
  updateRouteState,
}: PreviewRouteProbeOptions): void {
  const probeRef = useRef<{ key: string; sawOpeningState: boolean } | null>(null);
  // A preview link is checked before the preview may replace its file: always when it names
  // its session, and for a session-less link while this chat does not list the file yet.
  const probeSessionId = previewRouteProbeSessionId({
    routeFilePath,
    explicitSessionId,
    sessionId,
    routeFileIsStaleSelection: selection.selectedWasStale && selectorPath === routeFilePath,
    routeFileWasDeleted: [...files.values()].some((file) => file.path === routeFilePath && file.deletedAt !== null),
  });
  const probeKey = probeSessionId && routeFilePath ? `${probeSessionId}:${routeFilePath}` : null;
  // The probe starts once per link; a new click handler (every file update) must not restart it.
  const handleChatFileClickRef = useRef(handleChatFileClick);
  handleChatFileClickRef.current = handleChatFileClick;

  useEffect(() => {
    if (!probeKey || !routeFilePath || !probeSessionId) {
      probeRef.current = null;
      return;
    }
    if (probeRef.current?.key === probeKey) return;
    probeRef.current = { key: probeKey, sawOpeningState: false };
    handleChatFileClickRef.current(routeFilePath, { sourceSessionId: probeSessionId, waitForReady: true });
    return () => {
      if (probeRef.current?.key === probeKey) probeRef.current = null;
    };
  }, [probeKey, probeSessionId, routeFilePath]);

  useEffect(() => {
    const probe = probeRef.current;
    if (!probe || probe.key !== probeKey) return;
    if (pendingFileOpen?.kind === "opening" && pendingFileOpen.path === routeFilePath) {
      probe.sawOpeningState = true;
      return;
    }
    if (
      allowUnlistedSelectedPath ||
      pendingFileOpen?.kind === "exhausted" ||
      (probe.sawOpeningState && pendingFileOpen === null)
    ) {
      probeRef.current = null;
    }
  }, [allowUnlistedSelectedPath, probeKey, pendingFileOpen, routeFilePath]);

  useEffect(() => {
    // Only a preview route is normalized: when the address has just moved to the chat
    // (Back to chat, another tab), the mode still says preview for a render.
    if (mode !== "preview" || routeMode !== "preview") return;
    // Right after a reload the chat's session is not known yet, so its file lists are empty and the
    // address's file looks stale. Judging it now would erase it from the address (and from the saved
    // view tab), leaving the preview blank; the probe decides once the session is known.
    if (routeFilePath && !sessionId && !explicitSessionId && !sessionDiscoveryResolved) return;
    if (probeKey && probeRef.current?.key === probeKey && selectorPath === routeFilePath) return;
    const nextPath = selection.routePath;
    if (selectorPath === nextPath && routeFilePath === nextPath) return;
    setSelectorPath(nextPath);
    updateRouteState({ mode: "preview", filePath: nextPath }, { replace: true });
  }, [
    explicitSessionId,
    mode,
    probeKey,
    routeFilePath,
    routeMode,
    selection,
    selectorPath,
    sessionDiscoveryResolved,
    sessionId,
    setSelectorPath,
    updateRouteState,
  ]);
}
