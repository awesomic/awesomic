import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { ArtifactDiscoveryResponse } from "../api/artifact-discovery";
import { isCwdFileAccessDenied, isCwdFileAuthorizationFailure, listFiles, probeFileExists } from "../api/cwd-files";
import {
  createPendingFileOpenController,
  type PendingFileOpenController,
  type PendingFileOpenControllerState,
} from "../lib/pending-file-open-controller";
import { previewMissMessage } from "../lib/preview-miss-reason";
import type { TaskConversationAccessLossHandler } from "../lib/task-conversation-access-loss";
import {
  buildChatLinkProbeCandidates,
  buildWorkspaceImageProbeCandidates,
  uniqueProjectPathEndingWith,
} from "../lib/workspace-link";
import type { FileWriteEntry } from "../stores/chat-session-store";

export const PENDING_FILE_OPEN_RETRY_AT_MS = [0, 1000, 3000, 7000, 12000] as const;

export interface ChatFileOpenOptions {
  /** Only an explicit post-write action may wait for sandbox publication. */
  waitForReady?: boolean;
  /** Archived durable rows probe the provider session that owns the file. */
  sourceSessionId?: string;
  /** A picked path (Files, a comment) opens only as named, never as a same-named file elsewhere. */
  exactPath?: boolean;
  /** Folders the linking reply named; the link opens from the one named folder before the path as written. */
  replyFolders?: readonly string[];
}

export type PendingFileOpenState = PendingFileOpenControllerState;

export interface ProjectFileReadySignal {
  nonce: number;
  sessionId: string;
  paths: readonly string[];
}

interface UseTrustedPreviewSelectionOptions {
  accessScopeKey: string | null;
  sessionId: string | null;
  selectedPath: string | null;
  files: ReadonlyMap<string, FileWriteEntry>;
  discovery: ArtifactDiscoveryResponse;
  projectFileReadySignal?: ProjectFileReadySignal | null;
  onOpenPath: (path: string) => void;
  onAccessLoss?: TaskConversationAccessLossHandler;
}

interface TrustedPreviewSelectionResult {
  allowUnlistedSelectedPath: boolean;
  previewSessionId: string | null;
  openPreviewPath: (path: string) => void;
  handleChatFileClick: (path: string, sourceSessionIdOrOptions?: string | ChatFileOpenOptions) => void;
  pendingFileOpen: PendingFileOpenState;
}

/**
 * Owns the narrow trust grant for chat-linked files that exist in the workspace
 * but have not appeared in discovery yet, plus bounded post-write publication
 * reconciliation. Every path is still verified through the authorized read
 * route; file_write and project SSE events are hints, never authority.
 */
export function useTrustedPreviewSelection({
  accessScopeKey,
  sessionId,
  selectedPath,
  files,
  discovery,
  projectFileReadySignal = null,
  onOpenPath,
  onAccessLoss,
}: UseTrustedPreviewSelectionOptions): TrustedPreviewSelectionResult {
  const [trustedSelection, setTrustedSelection] = useState<{
    accessScopeKey: string;
    sessionId: string;
    path: string;
  } | null>(null);
  const [pendingFileOpen, setPendingFileOpen] = useState<PendingFileOpenState>(null);
  const activeRequestAccessScopeRef = useRef<string | null>(null);
  const onOpenPathRef = useRef(onOpenPath);
  onOpenPathRef.current = onOpenPath;
  const onAccessLossRef = useRef(onAccessLoss);
  onAccessLossRef.current = onAccessLoss;
  const accessScopeRef = useRef(accessScopeKey);
  accessScopeRef.current = accessScopeKey;
  const previousAccessScopeRef = useRef(accessScopeKey);
  const previousSelectedPathRef = useRef(selectedPath);
  const previousSessionIdRef = useRef(sessionId);
  const controllerRef = useRef<PendingFileOpenController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createPendingFileOpenController({
      probe: async (candidateSessionId, path, signal) => {
        const requestAccessScopeKey = activeRequestAccessScopeRef.current;
        try {
          return await probeFileExists(candidateSessionId, path, { signal });
        } catch (error) {
          if (
            requestAccessScopeKey &&
            activeRequestAccessScopeRef.current === requestAccessScopeKey &&
            accessScopeRef.current === requestAccessScopeKey &&
            isCwdFileAuthorizationFailure(error)
          ) {
            onAccessLossRef.current?.(error);
          }
          throw error;
        }
      },
      isAuthorizationFailure: isCwdFileAuthorizationFailure,
      isAccessDenied: isCwdFileAccessDenied,
      onOpen: (request) => {
        const requestAccessScopeKey = activeRequestAccessScopeRef.current;
        activeRequestAccessScopeRef.current = null;
        if (!requestAccessScopeKey || accessScopeRef.current !== requestAccessScopeKey) return;
        if (!request.isKnownPath) {
          setTrustedSelection({
            accessScopeKey: requestAccessScopeKey,
            sessionId: request.sessionId,
            path: request.path,
          });
        }
        onOpenPathRef.current(request.path);
      },
      onNotFound: (path, reason) => {
        activeRequestAccessScopeRef.current = null;
        toast.error(previewMissMessage(path, reason));
      },
      onUnavailable: (path) => {
        activeRequestAccessScopeRef.current = null;
        toast.error(`Couldn't open ${path}: file unavailable.`);
      },
      findProjectPathEndingWith: async (candidateSessionId, path, replyFolders) =>
        uniqueProjectPathEndingWith(
          path,
          (await listFiles(candidateSessionId)).map((file) => file.path),
          replyFolders,
        ),
      onStateChange: setPendingFileOpen,
      retryAtMs: PENDING_FILE_OPEN_RETRY_AT_MS,
    });
  }

  useEffect(() => {
    if (previousAccessScopeRef.current === accessScopeKey) return;
    previousAccessScopeRef.current = accessScopeKey;
    activeRequestAccessScopeRef.current = null;
    controllerRef.current?.cancel();
    setTrustedSelection(null);
  }, [accessScopeKey]);

  useEffect(() => {
    if (previousSelectedPathRef.current === selectedPath) return;
    previousSelectedPathRef.current = selectedPath;
    activeRequestAccessScopeRef.current = null;
    controllerRef.current?.cancel();
    setTrustedSelection((current) => (current?.path === selectedPath ? current : null));
  }, [selectedPath]);

  useEffect(() => {
    if (previousSessionIdRef.current === sessionId) return;
    const firstAnswer = previousSessionIdRef.current === null;
    previousSessionIdRef.current = sessionId;
    // The chat's session lookup answering for the first time changes nothing for a request
    // already in flight: with no session yet, a request can only start from a link that
    // names its own session (a Preview address, an older session's file), so it does not
    // depend on the chat's. Dropping it would read as "probe finished", and the address
    // would lose the file it names. A move from one session to another still cancels.
    if (firstAnswer) return;
    activeRequestAccessScopeRef.current = null;
    controllerRef.current?.cancel();
  }, [sessionId]);

  useEffect(() => () => controllerRef.current?.cancel(false), []);

  const handleChatFileClick = useCallback(
    (path: string, sourceSessionIdOrOptions: string | ChatFileOpenOptions = {}) => {
      activeRequestAccessScopeRef.current = null;
      controllerRef.current?.cancel();
      const sourceSessionId =
        typeof sourceSessionIdOrOptions === "string"
          ? sourceSessionIdOrOptions
          : (sourceSessionIdOrOptions.sourceSessionId ?? sessionId ?? undefined);
      const options = typeof sourceSessionIdOrOptions === "string" ? {} : sourceSessionIdOrOptions;
      if (!accessScopeKey || !sourceSessionId) {
        // The click has no access scope to probe with: say so where the link
        // is, instead of returning without a word.
        setPendingFileOpen({ kind: "exhausted", path, failure: "forbidden" });
        return;
      }
      const requestAccessScopeKey = accessScopeKey;
      const isActiveSession = sourceSessionId === sessionId;

      const activeFilesByPath = new Map([...files.values()].map((file) => [file.path, file] as const));
      const liveFile = isActiveSession ? activeFilesByPath.get(path) : undefined;
      if (liveFile?.deletedAt != null) {
        // Locally known deletion: the transcript entry carries `deletedAt`, so
        // no probe is needed and no server reason exists. Say the actual cause
        // instead of the generic miss sentence.
        toast.error(`Couldn't open ${path}: the agent deleted this file.`);
        return;
      }

      const waitForReady = options.waitForReady === true;
      const searchProject = !waitForReady && options.exactPath !== true;
      const knownPaths = new Set<string>();
      const chatWrittenPaths: string[] = [];
      if (isActiveSession) {
        for (const file of activeFilesByPath.values()) {
          if (file.deletedAt === null) chatWrittenPaths.push(file.path);
        }
        for (const candidatePath of [
          ...chatWrittenPaths,
          ...discovery.previews.map((preview) => preview.path),
          ...discovery.items.map((item) => item.path),
        ]) {
          if (activeFilesByPath.get(candidatePath)?.deletedAt == null) knownPaths.add(candidatePath);
        }
      }
      // A picked path opens only as named. A plain chat link tries the reply's
      // folder and this chat's own write before a same-named file another chat
      // wrote. A post-write open (a Preview address, a write card) names its
      // exact path, so it stays first.
      const probeCandidates = (
        options.exactPath === true
          ? [path]
          : searchProject
            ? buildChatLinkProbeCandidates(path, {
                chatWrittenPaths,
                knownPaths: [...knownPaths],
                replyFolders: options.replyFolders ?? [],
              })
            : buildWorkspaceImageProbeCandidates(path, [...knownPaths])
      )
        .filter((candidatePath) => candidatePath === path || activeFilesByPath.get(candidatePath)?.deletedAt == null)
        .map((candidatePath) => ({ path: candidatePath, isKnownPath: knownPaths.has(candidatePath) }));
      activeRequestAccessScopeRef.current = requestAccessScopeKey;
      controllerRef.current?.begin({
        sessionId: sourceSessionId,
        path,
        waitForReady,
        isKnownPath: knownPaths.has(path),
        probeCandidates,
        searchProject,
        ...(options.replyFolders?.length ? { replyFolders: options.replyFolders } : {}),
      });
    },
    [accessScopeKey, discovery.items, discovery.previews, files, sessionId],
  );

  /**
   * Open a path the person picked (Files, the page switcher, a comment). A path
   * this session already lists opens at once; any other project file — written by
   * another chat, uploaded — goes through the same authorized probe as a chat link,
   * so it is trusted once it exists instead of being replaced by the preferred file.
   */
  const openPreviewPath = useCallback(
    (path: string) => {
      if (!accessScopeKey) return;
      const listed =
        [...files.values()].some((file) => file.path === path && file.deletedAt === null) ||
        discovery.previews.some((preview) => preview.path === path) ||
        discovery.items.some((item) => item.path === path);
      if (!listed && sessionId) {
        handleChatFileClick(path, { exactPath: true });
        return;
      }
      activeRequestAccessScopeRef.current = null;
      setTrustedSelection(null);
      controllerRef.current?.cancel();
      onOpenPath(path);
    },
    [accessScopeKey, discovery.items, discovery.previews, files, handleChatFileClick, onOpenPath, sessionId],
  );

  useEffect(() => {
    if (!projectFileReadySignal) return;
    controllerRef.current?.signalReady(projectFileReadySignal.sessionId, projectFileReadySignal.paths);
  }, [projectFileReadySignal]);

  const trustedSelectionIsCurrent =
    accessScopeKey !== null &&
    trustedSelection?.accessScopeKey === accessScopeKey &&
    trustedSelection.path === selectedPath;

  return {
    allowUnlistedSelectedPath: trustedSelectionIsCurrent,
    previewSessionId:
      accessScopeKey === null ? null : trustedSelectionIsCurrent ? trustedSelection.sessionId : sessionId,
    openPreviewPath,
    handleChatFileClick,
    pendingFileOpen,
  };
}

export function buildTrustedPreviewAccessScopeKey(
  taskId: string,
  principalKey: string,
  accessGeneration: number,
): string {
  return JSON.stringify([taskId, principalKey, accessGeneration]);
}
