import { useCallback, useEffect, useRef } from "react";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { WorkspaceTargetKind } from "../components/chat/AgentChatView";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { ProjectLinkRef } from "../lib/project-html-asset-ref";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import { resolveProjectPath } from "../lib/project-path-resolver";

/** Where a link in a previewed document goes: Preview, Files, or ask the project first. */
export type PreviewLinkRoute = "file" | "folder" | "resolve";

/**
 * A link written with a trailing `/`, or one naming a folder already known, opens Files.
 * A path nothing has looked up yet (`pending`) is asked of the project first when there
 * is one, so `[Leads](./leads)` still opens the folder; every other path opens in Preview.
 */
export function previewLinkRoute(
  target: ProjectLinkRef,
  kind: WorkspaceTargetKind,
  canResolve: boolean,
): PreviewLinkRoute {
  if (target.folder || kind === "folder") return "folder";
  if (kind === "pending" && canResolve) return "resolve";
  return "file";
}

interface PreviewLinkRouterOptions {
  projectId: string | null;
  workspaceTargetKind: (path: string) => WorkspaceTargetKind;
  openFile: (path: string) => void;
  openFolder: (path: string) => void;
  /** Called before a folder opens, so Files is not hidden behind the full-screen preview. */
  leaveFullscreen: () => void;
  /** Changes whenever the person navigates (view or file); a lookup still answering then opens nothing. */
  navigationKey: string;
}

/**
 * Opens what a link in a previewed document names. The returned callback never changes,
 * so a host re-rendering on every chat update does not re-render the document. A lookup
 * still answering is dropped by a later click, by any navigation, and on unmount.
 */
export function usePreviewLinkRouter(options: PreviewLinkRouterOptions): (target: ProjectLinkRef) => void {
  const latest = useRef(options);
  latest.current = options;
  const requestRef = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new navigation is what ends the earlier lookups.
  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [options.navigationKey],
  );
  return useCallback((target: ProjectLinkRef) => {
    const { projectId, workspaceTargetKind, openFile, openFolder, leaveFullscreen } = latest.current;
    requestRef.current += 1;
    const request = requestRef.current;
    const showFolder = () => {
      leaveFullscreen();
      openFolder(target.path);
    };
    const route = previewLinkRoute(target, workspaceTargetKind(target.path), projectId !== null);
    if (route === "folder") {
      showFolder();
      return;
    }
    if (route === "file" || projectId === null) {
      openFile(target.path);
      return;
    }
    void resolveProjectPath(projectId, target.path).then(
      (resolved) => {
        if (request !== requestRef.current) return;
        if (resolved.kind === "folder") showFolder();
        else openFile(target.path);
      },
      () => {
        if (request === requestRef.current) openFile(target.path);
      },
    );
  }, []);
}
